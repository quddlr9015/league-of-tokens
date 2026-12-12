// The green monster's rig as data: where each part goes, its order, pivot, clip and role. No code here.
// Made from the part pack's rig.json (canvas 864 x 1152); parts/green/*.webp are 1.5 px per rig unit.
export default {
 "name": "green",
 "source": "Token Monster Green",
 "canvas": [
  864,
  1152
 ],
 "view": [
  43,
  188,
  777,
  879
 ],
 "partsDir": "../parts/green/",
 "bodyPivot": [
  431.6,
  780.0
 ],
 "ground": [
  431.6,
  1011.6
 ],
 "parts": [
  { "id": "face_base", "role": "body", "side": 0, "file": "face_base.webp", "x": 98.6, "y": 288.0, "w": 665.4, "h": 688.8, "z": 0, "pivot": [  431.6,  780.0 ] },
  { "id": "head_fin_R", "role": "ear", "side": -1, "file": "head_fin_R.webp", "x": 188.0, "y": 244.2, "w": 171.6, "h": 198.6, "z": 1, "pivot": [  236.0,  420.0 ] },
  { "id": "head_fin_L", "role": "ear", "side": 1, "file": "head_fin_L.webp", "x": 505.4, "y": 246.0, "w": 168.0, "h": 194.4, "z": 2, "pivot": [  626.0,  420.0 ] },
  { "id": "face_cheek_R", "role": "cheek", "side": -1, "file": "face_cheek_R.webp", "x": 209.6, "y": 519.6, "w": 113.4, "h": 100.8, "z": 3, "pivot": [  264.8,  568.8 ] },
  { "id": "face_cheek_L", "role": "cheek", "side": 1, "file": "face_cheek_L.webp", "x": 551.6, "y": 519.0, "w": 111.6, "h": 101.4, "z": 4, "pivot": [  609.8,  568.8 ] },
  { "id": "blush_R", "role": "blush", "side": -1, "file": "face_cheek_R.webp", "x": 209.6, "y": 519.6, "w": 113.4, "h": 100.8, "z": 5, "pivot": [  264.8,  568.8 ] },
  { "id": "blush_L", "role": "blush", "side": 1, "file": "face_cheek_L.webp", "x": 551.6, "y": 519.0, "w": 111.6, "h": 101.4, "z": 6, "pivot": [  609.8,  568.8 ] },
  { "id": "eye_R_sclera", "role": "eye", "side": -1, "file": "eye_R_sclera.webp", "x": 308.6, "y": 465.0, "w": 87.0, "h": 87.0, "z": 7, "pivot": [  351.8,  508.2 ] },
  { "id": "eye_R_iris", "role": "pupil", "side": -1, "file": "eye_R_iris.webp", "x": 311.0, "y": 467.4, "w": 82.2, "h": 82.2, "z": 8, "pivot": [  351.8,  508.2 ], "clipBy": "eye_R_sclera" },
  { "id": "eye_R_highlight_main", "role": "glint", "side": -1, "file": "eye_R_highlight_main.webp", "x": 319.4, "y": 475.8, "w": 64.8, "h": 42.6, "z": 9, "pivot": [  351.8,  508.2 ], "clipBy": "eye_R_sclera" },
  { "id": "eye_R_closed", "role": "eyeClosed", "side": -1, "file": "eye_R_closed.webp", "x": 295.4, "y": 490.2, "w": 96.6, "h": 34.2, "z": 10, "pivot": [  351.8,  508.2 ] },
  { "id": "eye_L_sclera", "role": "eye", "side": 1, "file": "eye_L_sclera.webp", "x": 483.8, "y": 465.0, "w": 87.0, "h": 87.0, "z": 11, "pivot": [  527.0,  508.2 ] },
  { "id": "eye_L_iris", "role": "pupil", "side": 1, "file": "eye_L_iris.webp", "x": 486.2, "y": 467.4, "w": 82.2, "h": 82.2, "z": 12, "pivot": [  527.0,  508.2 ], "clipBy": "eye_L_sclera" },
  { "id": "eye_L_highlight_main", "role": "glint", "side": 1, "file": "eye_L_highlight_main.webp", "x": 494.6, "y": 475.8, "w": 65.4, "h": 42.6, "z": 13, "pivot": [  527.0,  508.2 ], "clipBy": "eye_L_sclera" },
  { "id": "eye_L_closed", "role": "eyeClosed", "side": 1, "file": "eye_L_closed.webp", "x": 483.2, "y": 489.6, "w": 98.4, "h": 34.8, "z": 14, "pivot": [  527.0,  508.2 ] },
  { "id": "mouth_cavity", "role": "mouthOpen", "side": 0, "file": "mouth_cavity.webp", "x": 317.6, "y": 555.6, "w": 237.6, "h": 130.8, "z": 15, "pivot": [  435.8,  582.0 ] },
  { "id": "mouth_tongue", "role": "tongue", "side": 0, "file": "mouth_tongue.webp", "x": 365.0, "y": 598.8, "w": 139.8, "h": 86.4, "z": 16, "pivot": [  435.8,  642.0 ], "clipBy": "mouth_cavity" },
  { "id": "mouth_teeth", "role": "teeth", "side": 0, "file": "mouth_teeth.webp", "x": 340.4, "y": 562.2, "w": 191.4, "h": 47.4, "z": 17, "pivot": [  435.8,  582.0 ], "clipBy": "mouth_cavity" },
  { "id": "mouth_closed", "role": "mouthClosed", "side": 0, "file": "mouth_closed.webp", "x": 332.6, "y": 553.8, "w": 202.2, "h": 67.2, "z": 18, "pivot": [  435.8,  585.0 ] },
  { "id": "leg_R", "role": "leg", "side": -1, "file": "leg_R.webp", "x": 161.6, "y": 802.2, "w": 230.4, "h": 209.4, "z": 19, "pivot": [  276.2,  1002.0 ] },
  { "id": "leg_L", "role": "leg", "side": 1, "file": "leg_L.webp", "x": 469.4, "y": 802.2, "w": 224.4, "h": 209.4, "z": 20, "pivot": [  584.6,  1002.0 ] },
  { "id": "arm_R", "role": "arm", "side": -1, "file": "arm_R.webp", "x": 184.4, "y": 643.8, "w": 190.2, "h": 167.4, "z": 21, "pivot": [  215.0,  702.0 ] },
  { "id": "arm_L", "role": "arm", "side": 1, "file": "arm_L.webp", "x": 486.8, "y": 643.8, "w": 190.2, "h": 167.4, "z": 22, "pivot": [  645.8,  702.0 ] }
 ]
}
