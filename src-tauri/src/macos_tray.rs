use super::{TrayLimit, TrayLook};
use block2::RcBlock;
use objc2::{
    rc::Retained,
    runtime::{AnyClass, AnyObject},
    AnyThread, MainThreadMarker,
};
use objc2_app_kit::{
    NSAccessibility, NSAttributedStringNSStringDrawing, NSAutoresizingMaskOptions, NSColor,
    NSCompositingOperation, NSFont, NSFontAttributeName, NSForegroundColorAttributeName, NSImage,
    NSRectFillUsingOperation,
};
use objc2_foundation::{
    NSAttributedString, NSData, NSDictionary, NSPoint, NSRect, NSSize, NSString,
};
use tauri::{image::Image, tray::TrayIcon};

/// The services' logos, at twice their size in points for high-DPI screens: 12, 14 and 18 points.
fn tray_logo(service: &str, color: bool, size: &str) -> &'static [u8] {
    macro_rules! logos {
        ($($service:literal),*) => {
            match (service, color, size) {
                $(
                    ($service, true, "small") => include_bytes!(concat!("../../app/tray/", $service, "-color-24.png")),
                    ($service, true, "large") => include_bytes!(concat!("../../app/tray/", $service, "-color-36.png")),
                    ($service, true, _) => include_bytes!(concat!("../../app/tray/", $service, "-color-28.png")),
                    ($service, false, "small") => include_bytes!(concat!("../../app/tray/", $service, "-mono-24.png")),
                    ($service, false, "large") => include_bytes!(concat!("../../app/tray/", $service, "-mono-36.png")),
                    ($service, false, _) => include_bytes!(concat!("../../app/tray/", $service, "-mono-28.png")),
                )*
                _ => &[],
            }
        };
    }
    logos!("claude", "codex", "antigravity")
}

const WARN_RED: [u8; 3] = [0xFF, 0x45, 0x3A];
/// Tauri hands the tray a picture at one pixel per point, and the menu bar fits it to 22 points high: a picture 44 pixels
/// high is drawn at half size, so a logo of 2n pixels drawn in its middle shows n points high and stays sharp.
const TRAY_PIXELS: u32 = 44;
/// A usage bar beside a logo: its width, height and the gap before it, in pixels at twice the points.
const BAR_WIDTH: u32 = 44;
const BAR_HEIGHT: u32 = 8;
const BAR_GAP: u32 = 6;

/// A subscription's menu bar picture and whether macOS should tint it to the menu bar (a template). A one-colour logo is
/// a black template; red past the warning, as a template cannot be red. With a bar, the bar is drawn beside the logo:
/// a grey track and a fill as long as the limit is used, in the template's black, or blue (red past the warning) in colour.
fn tray_picture(item: &TrayLimit, look: &TrayLook) -> Option<(tauri::image::Image<'static>, bool)> {
    let logo =
        tauri::image::Image::from_bytes(tray_logo(&item.service, look.color, &look.size)).ok()?;
    let (width, height) = (logo.width(), logo.height());
    let mut pixels = logo.rgba().to_vec();
    // OpenAI's logo is black in colour too, so it is always a template unless red.
    let black_logo = !look.color || item.service == "codex";
    if item.hot {
        for pixel in pixels.chunks_exact_mut(4) {
            pixel[..3].copy_from_slice(&WARN_RED);
        }
    }
    let template = black_logo && !item.hot && !(look.bar && look.color);
    let canvas_width = width + if look.bar { BAR_GAP + BAR_WIDTH } else { 0 };
    let logo_top = (TRAY_PIXELS - height.min(TRAY_PIXELS)) / 2;
    let mut canvas = vec![0u8; (canvas_width * TRAY_PIXELS * 4) as usize];
    for row in 0..height.min(TRAY_PIXELS) {
        let from = (row * width * 4) as usize;
        let to = ((row + logo_top) * canvas_width * 4) as usize;
        canvas[to..to + (width * 4) as usize]
            .copy_from_slice(&pixels[from..from + (width * 4) as usize]);
    }
    if !look.bar {
        return Some((
            tauri::image::Image::new_owned(canvas, canvas_width, TRAY_PIXELS),
            template,
        ));
    }
    let filled = ((item.used.clamp(0.0, 100.0) / 100.0) * BAR_WIDTH as f64).round() as u32;
    let fill_color: [u8; 4] = match (template, item.hot) {
        (true, _) => [0, 0, 0, 255],
        (false, true) => [WARN_RED[0], WARN_RED[1], WARN_RED[2], 255],
        (false, false) => [0x5B, 0x8D, 0xEF, 255],
    };
    let top = (TRAY_PIXELS - BAR_HEIGHT) / 2;
    for row in top..top + BAR_HEIGHT {
        for column in 0..BAR_WIDTH {
            // Rounded ends: the corner pixels stay clear.
            let edge = column.min(BAR_WIDTH - 1 - column);
            let corner = (row == top || row == top + BAR_HEIGHT - 1) && edge == 0;
            if corner {
                continue;
            }
            let at = ((row * canvas_width + width + BAR_GAP + column) * 4) as usize;
            let color = if column < filled {
                fill_color
            } else {
                [128, 128, 128, 110]
            };
            canvas[at..at + 4].copy_from_slice(&color);
        }
    }
    Some((
        tauri::image::Image::new_owned(canvas, canvas_width, TRAY_PIXELS),
        template,
    ))
}

struct Segment {
    image: Image<'static>,
    template: bool,
    label: String,
}

/// macOS can reorder status items individually. Draw all the segments in the same button.
pub(super) fn update(
    tray: &TrayIcon,
    text: &str,
    limits: &[TrayLimit],
    look: &TrayLook,
    tooltip: &str,
) {
    let mut segments: Vec<_> = limits
        .iter()
        .filter(|limit| limit.shown)
        .filter_map(|limit| {
            let (image, template) = tray_picture(limit, look)?;
            Some(Segment {
                image,
                template,
                label: limit.title.clone().unwrap_or_default(),
            })
        })
        .collect();
    if look.app_icon || segments.is_empty() {
        let icon = if look.color {
            &include_bytes!("../../app/tray@2x.png")[..]
        } else {
            &include_bytes!("../../app/tray-mono@2x.png")[..]
        };
        if let Ok(image) = Image::from_bytes(icon) {
            segments.push(Segment {
                image,
                template: !look.color,
                label: String::new(),
            });
        }
    }
    if let Some(last) = segments.last_mut() {
        if !text.is_empty() {
            if !last.label.is_empty() {
                last.label.push(' ');
            }
            last.label.push_str(text);
        }
    }

    let accessibility_label = tooltip.to_owned();
    let _ = tray.with_inner_tray_icon(move |inner| {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let Some(button) = inner.ns_status_item().and_then(|item| item.button(mtm)) else {
            return;
        };
        let Some(image) = render(&segments) else {
            return;
        };
        // The Tauri event view starts at the size of the initial icon.
        for view in button.subviews().iter() {
            if AnyClass::get(c"TaoTrayTarget").is_some_and(|class| view.class() == class) {
                view.setFrame(button.bounds());
                view.setAutoresizingMask(
                    NSAutoresizingMaskOptions::ViewWidthSizable
                        | NSAutoresizingMaskOptions::ViewHeightSizable,
                );
            }
        }
        button.setAccessibilityLabel(Some(&NSString::from_str(&accessibility_label)));
        button.setImage(Some(&image));
    });
}

fn native_image(image: &Image<'_>) -> Option<Retained<NSImage>> {
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, image.width(), image.height());
    encoder.set_color(png::ColorType::Rgba);
    encoder
        .write_header()
        .ok()?
        .write_image_data(image.rgba())
        .ok()?;
    let image = NSImage::initWithData(NSImage::alloc(), &NSData::with_bytes(&bytes))?;
    let size = image.size();
    image.setSize(NSSize::new(size.width / 2.0, size.height / 2.0));
    Some(image)
}

fn render(segments: &[Segment]) -> Option<Retained<NSImage>> {
    const HEIGHT: f64 = TRAY_PIXELS as f64 / 2.0;
    const SEGMENT_SPACING: f64 = 9.0;
    const LABEL_SPACING: f64 = 4.0;

    let template = segments.iter().all(|segment| segment.template);
    let font = NSFont::menuBarFontOfSize(0.0);
    let color = if template {
        NSColor::blackColor()
    } else {
        NSColor::labelColor()
    };
    let attributes = unsafe {
        NSDictionary::from_slices(
            &[NSFontAttributeName, NSForegroundColorAttributeName],
            &[font.as_ref() as &AnyObject, color.as_ref() as &AnyObject],
        )
    };
    let mut width: f64 = 0.0;
    let mut draw_segments = Vec::new();
    for segment in segments {
        let image = native_image(&segment.image)?;
        let label = unsafe {
            NSAttributedString::initWithString_attributes(
                NSAttributedString::alloc(),
                &NSString::from_str(&segment.label),
                Some(&attributes),
            )
        };
        let label_width = if segment.label.is_empty() {
            0.0
        } else {
            LABEL_SPACING + label.size().width.ceil()
        };
        let image_width = image.size().width.ceil();
        draw_segments.push((width, image, label, label_width, segment.template));
        width += image_width + label_width + SEGMENT_SPACING;
    }
    let width = width - SEGMENT_SPACING;
    if width <= 0.0 {
        return None;
    }

    let draw = RcBlock::new(move |_rect: NSRect| {
        for (x, image, label, label_width, tint) in &draw_segments {
            let size = image.size();
            let rect = NSRect::new(NSPoint::new(*x, (HEIGHT - size.height) / 2.0), size);
            image.drawInRect(rect);
            if *tint && !template {
                color.setFill();
                NSRectFillUsingOperation(rect, NSCompositingOperation::SourceAtop);
            }
            if *label_width > 0.0 {
                let y = ((HEIGHT - label.size().height) / 2.0).round();
                label.drawAtPoint(NSPoint::new(x + size.width.ceil() + LABEL_SPACING, y));
            }
        }
        true.into()
    });
    let picture =
        NSImage::imageWithSize_flipped_drawingHandler(NSSize::new(width, HEIGHT), false, &draw);
    picture.setTemplate(template);
    Some(picture)
}
