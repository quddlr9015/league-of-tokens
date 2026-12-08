// A flat world map of country totals (a choropleth), in one of two layers:
//   usage: one colour in five steps, darker for more tokens, relative to the top country;
//   ai:    each country in the colour of the AI it uses most, deeper the larger that AI's share.
// Countries too small to hit on a 1:110m map get a dot at their centre. The map zooms with
// Cmd/Ctrl + scroll, a trackpad pinch or its + and - buttons, and pans by dragging; a plain scroll
// still scrolls the panel. Built once and moved
// into each redraw of the panel. d3-geo and topojson-client are loaded as classic scripts
// before this module (see index.html).
import { familyColor, familyDot, rankSplit } from './families.js'
import { ALPHA2, WORLD } from './vendor/world.js'

const SVG_NS = 'http://www.w3.org/2000/svg'
const USAGE_STEPS = 5
/** Room above the map for the layer switch. */
const TOP = 30
/** A country drawn smaller than this many square pixels also gets a dot. */
const SMALL_AREA = 60
const MAX_ZOOM = 12
const BUTTON_ZOOM = 2
const DOT_RADIUS = 4
/** A press that moves farther than this many pixels is a drag, not a click. */
const DRAG_THRESHOLD = 4
const ZOOM_ANIMATION_MS = 450
const HINT_MS = 1400
/** Two clicks this close in time and space are a double-click, which zooms in. */
const DOUBLE_CLICK_MS = 350
const DOUBLE_CLICK_DISTANCE = 8
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform)

// No one uploads from Antarctica, and leaving it out gives the rest more room.
const FEATURES = topojson
  .feature(WORLD, WORLD.objects.countries)
  .features.map((feature) => ({ feature, code: ALPHA2[feature.id] ?? null }))
  .filter(({ code }) => code !== 'AQ')
/** [longitude, latitude] of places a 1:110m map leaves out, so they can still be shown as dots. */
const NOT_ON_MAP = {
  SG: [103.82, 1.35], HK: [114.17, 22.32], MO: [113.54, 22.2], BH: [50.56, 26.07], MT: [14.43, 35.9],
  MU: [57.55, -20.25], MV: [73.5, 4.17], AD: [1.52, 42.51], MC: [7.42, 43.74], LI: [9.55, 47.16],
  SM: [12.46, 43.94], BB: [-59.54, 13.19], AG: [-61.8, 17.07], KN: [-62.78, 17.36], LC: [-60.98, 13.91],
  VC: [-61.2, 13.25], GD: [-61.68, 12.12], DM: [-61.37, 15.41], SC: [55.49, -4.68], KM: [43.87, -11.88],
  ST: [6.61, 0.19], CV: [-23.6, 15.12], TO: [-175.2, -21.18], WS: [-172.1, -13.76], KI: [173.0, 1.42],
  MH: [171.18, 7.13], FM: [158.21, 6.92], PW: [134.58, 7.51], NR: [166.93, -0.52], TV: [179.2, -8.52],
  GI: [-5.35, 36.14], JE: [-2.13, 49.21], GG: [-2.58, 49.45], IM: [-4.55, 54.24], FO: [-6.91, 62.01],
  AW: [-69.97, 12.52], CW: [-68.99, 12.17], BM: [-64.75, 32.31], KY: [-81.25, 19.31], GU: [144.79, 13.44],
  RE: [55.54, -21.12], MQ: [-61.02, 14.64], GP: [-61.55, 16.27], PF: [-149.41, -17.68], VA: [12.45, 41.9]
}

const COLLECTION = { type: 'FeatureCollection', features: FEATURES.map(({ feature }) => feature) }

const svgElement = (name, attributes = {}) => {
  const element = document.createElementNS(SVG_NS, name)
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value)
  return element
}

/** 1 to USAGE_STEPS; the square root keeps a country with a quarter of the top usage visible. */
export const usageStep = (tokens, peak) => Math.max(1, Math.ceil(Math.sqrt(tokens / peak) * USAGE_STEPS))

/** Fill for one usage step, from the light end of the scale to the full accent. */
export const usageColor = (step) => 'color-mix(in srgb, var(--heat) ' + Math.round((step / USAGE_STEPS) * 100) + '%, var(--land))'

/** Fill for a country's top AI: its colour, from 35% at a bare lead to full when it is all that is used. */
export function aiColor(top) {
  return 'color-mix(in srgb, ' + familyColor(top.family) + ' ' + Math.round(35 + 65 * top.share) + '%, var(--land))'
}

/**
 * options: { layer: 'usage' | 'ai', strings, format: { tokens, money, count, name, flag },
 *            onSelect(code), onLayerChange(layer) }
 */
export function createMap(options) {
  const { strings, format } = options
  let layer = options.layer === 'ai' ? 'ai' : 'usage'
  let entries = new Map()
  let mine = null
  let selected = null
  let width = 0
  let height = 0
  /** The current projection's path generator, for zooming to a country's bounds. */
  let geoPath = null
  /** Zoom and pan as an SVG transform: translate(x, y) scale(k). */
  let view = { k: 1, x: 0, y: 0 }
  let animation = null
  /** Set while a pointer is down on the map: where it started and whether it has moved enough to pan. */
  let press = null
  let hintTimer = 0
  /** The last click on the map, to tell a double-click. The browser's own dblclick is lost when a
   *  first click selects a country and the panel redraws around the map. */
  let lastClick = null

  const element = document.createElement('div')
  element.className = 'map-card'
  const head = document.createElement('div')
  head.className = 'map-head'
  const zoomButtons = document.createElement('div')
  zoomButtons.className = 'map-zoom'
  zoomButtons.innerHTML =
    '<button data-zoom="in" aria-label="' + strings.zoomIn + '" title="' + strings.zoomIn + '">+</button>' +
    '<button data-zoom="out" aria-label="' + strings.zoomOut + '" title="' + strings.zoomOut + '">−</button>' +
    '<button data-zoom="reset" aria-label="' + strings.zoomReset + '" title="' + strings.zoomReset + '">' +
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg></button>'
  const svg = svgElement('svg', { role: 'img', 'aria-label': strings.mapLabel })
  const viewport = svgElement('g', { class: 'viewport' })
  const countries = svgElement('g', { class: 'countries' })
  const dots = svgElement('g', { class: 'dots' })
  const paths = FEATURES.map(({ code }) => {
    const path = svgElement('path', { class: 'country', 'vector-effect': 'non-scaling-stroke' })
    if (code) path.dataset.code = code
    countries.append(path)
    return path
  })
  viewport.append(countries, dots)
  svg.append(viewport)
  const tip = document.createElement('div')
  tip.className = 'map-tip hidden'
  const hint = document.createElement('div')
  hint.className = 'map-hint hidden'
  hint.textContent = IS_MAC ? strings.zoomHintMac : strings.zoomHintOther
  const legend = document.createElement('div')
  legend.className = 'map-legend'
  element.append(head, zoomButtons, svg, tip, hint, legend)

  function drawHead() {
    head.innerHTML = '<div class="segmented small">' + [['usage', strings.layerUsage], ['ai', strings.layerAi]].map(([value, label]) =>
      '<button data-map-layer="' + value + '" aria-pressed="' + (layer === value) + '">' + label + '</button>').join('') + '</div>'
  }

  function drawLegend() {
    if (layer === 'usage') {
      const swatches = Array.from({ length: USAGE_STEPS }, (_, index) => '<span class="step" style="background:' + usageColor(index + 1) + '"></span>').join('')
      legend.innerHTML = '<span class="muted">' + strings.legendLess + '</span><span class="steps">' + swatches + '</span><span class="muted">' + strings.legendMore + '</span>'
      return
    }
    // One key per AI that leads somewhere on the map, most countries first.
    const leads = new Map()
    for (const entry of entries.values()) {
      const top = rankSplit(entry.families)[0]
      if (top) leads.set(top.family, (leads.get(top.family) ?? 0) + 1)
    }
    const keys = [...leads.entries()].sort((a, b) => b[1] - a[1])
      .map(([family]) => '<span class="key">' + familyDot(family) + format.familyLabel(family) + '</span>').join('')
    legend.innerHTML = '<span class="muted">' + strings.legendTopAi + '</span>' + (keys || '<span class="muted">–</span>')
  }

  /** Keeps the map covering the frame: no zooming out past the whole world, no panning it out of sight. */
  function clampView({ k, x, y }) {
    const scale = Math.max(1, Math.min(MAX_ZOOM, k))
    return {
      k: scale,
      x: Math.max(width - width * scale, Math.min(0, x)),
      y: Math.max(height - height * scale, Math.min(0, y))
    }
  }

  function applyView() {
    viewport.setAttribute('transform', 'translate(' + view.x + ',' + view.y + ') scale(' + view.k + ')')
    // Dots keep their size on screen at any zoom, and give way once their country's own shape is
    // big enough to hit. Places the map leaves out have no area and keep their dot.
    for (const dot of dots.children) {
      dot.setAttribute('r', String(DOT_RADIUS / view.k))
      const area = Number(dot.dataset.area)
      dot.classList.toggle('hidden', area > 0 && area * view.k * view.k >= SMALL_AREA)
    }
    element.classList.toggle('zoomed', view.k > 1)
    zoomButtons.querySelector('[data-zoom="out"]').disabled = view.k <= 1
    zoomButtons.querySelector('[data-zoom="reset"]').disabled = view.k <= 1
    zoomButtons.querySelector('[data-zoom="in"]').disabled = view.k >= MAX_ZOOM
  }

  function setView(next) {
    animation = null
    view = clampView(next)
    applyView()
  }

  /** Eases from the current view to `target`, for the buttons and for zooming to a country. */
  function animateTo(target) {
    const from = view
    const to = clampView(target)
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return setView(to)
    const startedAt = performance.now()
    const step = (now) => {
      if (animation !== step) return
      const progress = Math.min(1, (now - startedAt) / ZOOM_ANIMATION_MS)
      const eased = 1 - (1 - progress) ** 3
      view = { k: from.k + (to.k - from.k) * eased, x: from.x + (to.x - from.x) * eased, y: from.y + (to.y - from.y) * eased }
      applyView()
      if (progress < 1) requestAnimationFrame(step)
      else animation = null
    }
    animation = step
    requestAnimationFrame(step)
  }

  /** The view after zooming by `factor` with the point (px, py) in the frame staying put. */
  function zoomedAt(factor, px, py) {
    const k = Math.max(1, Math.min(MAX_ZOOM, view.k * factor))
    return { k, x: px - ((px - view.x) * k) / view.k, y: py - ((py - view.y) * k) / view.k }
  }

  /** A pointer event's position in the map's own pixels. */
  function pointOf(event) {
    const box = svg.getBoundingClientRect()
    return [((event.clientX - box.left) * width) / box.width, ((event.clientY - box.top) * height) / box.height]
  }

  /** Projects the map to the current width and redraws shapes and dots. */
  function draw() {
    if (width === 0) return
    height = Math.round(width * 0.48) + TOP
    svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height)
    svg.setAttribute('height', String(height))
    const projection = d3.geoEqualEarth().fitExtent([[6, TOP], [width - 6, height - 6]], COLLECTION)
    geoPath = d3.geoPath(projection)
    FEATURES.forEach(({ feature }, index) => paths[index].setAttribute('d', geoPath(feature) ?? ''))
    dots.replaceChildren()
    const addDot = ([x, y], code, area) =>
      dots.append(svgElement('circle', { class: 'dot-marker', cx: x, cy: y, r: DOT_RADIUS, 'data-code': code, 'data-area': area, 'vector-effect': 'non-scaling-stroke' }))
    FEATURES.forEach(({ feature, code }) => {
      const area = geoPath.area(feature)
      if (code && entries.has(code) && area < SMALL_AREA) addDot(geoPath.centroid(feature), code, area)
    })
    for (const code of entries.keys()) if (NOT_ON_MAP[code]) addDot(projection(NOT_ON_MAP[code]), code, 0)
    // A new size starts from the whole world again.
    setView({ k: 1, x: 0, y: 0 })
    paint()
  }

  function fillFor(code) {
    const entry = entries.get(code)
    if (!entry) return ''
    if (layer === 'ai') {
      const top = rankSplit(entry.families)[0]
      return top ? aiColor(top) : ''
    }
    const peak = Math.max(...[...entries.values()].map((item) => item.tokens))
    return usageColor(usageStep(entry.tokens, peak))
  }

  /** Colours and outlines; shapes stay as drawn. */
  function paint() {
    for (const shape of [...paths, ...dots.children]) {
      const code = shape.dataset.code ?? null
      shape.style.fill = code ? fillFor(code) : ''
      shape.classList.toggle('has-data', code !== null && entries.has(code))
      shape.classList.toggle('mine', code !== null && code === mine)
      shape.classList.toggle('selected', code !== null && code === selected)
    }
    // The selected country is drawn last, so its outline is not hidden under a neighbour's.
    const chosen = paths.find((path) => path.dataset.code === selected)
    if (chosen) countries.append(chosen)
  }

  function showTip(event, code) {
    const entry = entries.get(code)
    let detail = '<div class="muted">' + strings.mapNoData + '</div>'
    if (entry) {
      const split = rankSplit(entry.families).slice(0, 3)
        .map((part) => format.familyLabel(part.family) + ' ' + Math.round(part.share * 100) + '%').join(' · ')
      detail = '<div class="num">' + format.tokens(entry.tokens) + entry.unit + ' · ' + format.money(entry.cost) + entry.unit + '</div>' +
        (split ? '<div class="muted num">' + split + '</div>' : '')
    }
    tip.innerHTML = '<div class="title">' + (entry ? '#' + entry.rank + ' ' : '') + format.flag(code) + ' ' + format.name(code) + '</div>' + detail
    tip.classList.remove('hidden')
    const box = element.getBoundingClientRect()
    const x = Math.max(6, Math.min(event.clientX - box.left + 12, box.width - tip.offsetWidth - 6))
    const y = Math.max(6, event.clientY - box.top - tip.offsetHeight - 10)
    tip.style.transform = 'translate(' + x + 'px,' + y + 'px)'
  }

  function showHint() {
    hint.classList.remove('hidden')
    clearTimeout(hintTimer)
    hintTimer = setTimeout(() => hint.classList.add('hidden'), HINT_MS)
  }

  head.addEventListener('click', (event) => {
    const button = event.target.closest('[data-map-layer]')
    if (!button || button.dataset.mapLayer === layer) return
    layer = button.dataset.mapLayer
    options.onLayerChange(layer)
    drawHead()
    drawLegend()
    paint()
  })

  zoomButtons.addEventListener('click', (event) => {
    const action = event.target.closest('[data-zoom]')?.dataset.zoom
    if (action === 'reset') animateTo({ k: 1, x: 0, y: 0 })
    else if (action) animateTo(zoomedAt(action === 'in' ? BUTTON_ZOOM : 1 / BUTTON_ZOOM, width / 2, height / 2))
  })

  // Cmd/Ctrl + scroll and a trackpad pinch (which arrives as a wheel event with ctrlKey) zoom; a plain
  // scroll is left to the panel, with a hint on how to zoom.
  svg.addEventListener('wheel', (event) => {
    if (!event.ctrlKey && !event.metaKey) {
      showHint()
      return
    }
    event.preventDefault()
    const [px, py] = pointOf(event)
    setView(zoomedAt(Math.exp(-event.deltaY * 0.01), px, py))
  }, { passive: false })

  svg.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return
    press = { startX: event.clientX, startY: event.clientY, lastX: event.clientX, lastY: event.clientY, dragging: false }
  })
  svg.addEventListener('pointermove', (event) => {
    if (press) {
      if (!press.dragging && Math.hypot(event.clientX - press.startX, event.clientY - press.startY) > DRAG_THRESHOLD && view.k > 1) {
        press.dragging = true
        svg.setPointerCapture(event.pointerId)
        tip.classList.add('hidden')
      }
      if (press.dragging) {
        const box = svg.getBoundingClientRect()
        const ratio = width / box.width
        setView({ k: view.k, x: view.x + (event.clientX - press.lastX) * ratio, y: view.y + (event.clientY - press.lastY) * ratio })
        press.lastX = event.clientX
        press.lastY = event.clientY
        return
      }
    }
    const code = event.target.dataset?.code
    if (code) showTip(event, code)
    else tip.classList.add('hidden')
  })
  svg.addEventListener('pointerup', (event) => {
    const wasDrag = press?.dragging
    press = null
    if (wasDrag) return
    const now = performance.now()
    const isDouble = lastClick !== null && now - lastClick.time < DOUBLE_CLICK_MS &&
      Math.hypot(event.clientX - lastClick.x, event.clientY - lastClick.y) < DOUBLE_CLICK_DISTANCE
    lastClick = isDouble ? null : { time: now, x: event.clientX, y: event.clientY }
    if (isDouble) {
      const [px, py] = pointOf(event)
      animateTo(zoomedAt(BUTTON_ZOOM, px, py))
      return
    }
    const code = event.target.dataset?.code
    if (code) options.onSelect(code)
  })
  svg.addEventListener('pointercancel', () => {
    press = null
  })
  svg.addEventListener('pointerleave', () => tip.classList.add('hidden'))

  // Drawn on the next frame: resizing the map can add or remove the panel's scrollbar, which would
  // otherwise change the width again inside the same observer callback.
  new ResizeObserver(() => {
    requestAnimationFrame(() => {
      const next = Math.round(element.clientWidth)
      if (next === width || next === 0) return
      width = next
      draw()
    })
  }).observe(element)

  drawHead()
  drawLegend()

  return {
    element,
    /** New totals, the person's own country and the selected one. */
    update(countryEntries, myCountry, selectedCountry) {
      const changed = countryEntries.length !== entries.size || countryEntries.some((entry) => !entries.has(entry.country))
      entries = new Map(countryEntries.map((entry) => [entry.country, entry]))
      mine = myCountry
      selected = selectedCountry
      // Which countries get a dot depends on which have totals.
      if (changed) draw()
      else paint()
      drawLegend()
    },
    /** Zooms to a country so it fills about two thirds of the frame. */
    zoomTo(code) {
      if (!geoPath) return
      const feature = FEATURES.find((item) => item.code === code)?.feature
      let bounds = feature ? geoPath.bounds(feature) : null
      const dot = [...dots.children].find((item) => item.dataset.code === code)
      if (!feature && dot) {
        const [cx, cy] = [Number(dot.getAttribute('cx')), Number(dot.getAttribute('cy'))]
        bounds = [[cx - 12, cy - 12], [cx + 12, cy + 12]]
      }
      if (!bounds) return
      const [[x0, y0], [x1, y1]] = bounds
      const k = Math.max(1, Math.min(MAX_ZOOM / 2, 0.66 / Math.max((x1 - x0) / width, (y1 - y0) / height)))
      animateTo({ k, x: width / 2 - (k * (x0 + x1)) / 2, y: height / 2 - (k * (y0 + y1)) / 2 })
    }
  }
}




