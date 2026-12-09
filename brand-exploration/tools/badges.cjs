// Flat tier badges and podium medals for the new skins: one geometric grammar, told apart without colour.
// Iron to Silver: a ring with 1 to 3 modules. Gold to Diamond: a rounded square with 4, 5, 6 and 9 modules.
// Master to Challenger: a solid plate with the full grid knocked out, then one and two outer frames.
const fs = require('fs')
const out = process.argv[2]
fs.mkdirSync(out + '/tiers', { recursive: true })
fs.mkdirSync(out + '/trophies', { recursive: true })
const TIERS = [
  ['iron', '#8A8F99'], ['bronze', '#C07B4A'], ['silver', '#AEB8C6'], ['gold', '#E1B847'], ['platinum', '#4FB8AA'],
  ['emerald', '#47C27E'], ['diamond', '#6F9DFF'], ['master', '#A77CF4'], ['grandmaster', '#F0686A'], ['challenger', '#F5D061']
]
// Module centres on a 3 by 3 grid of the 64 viewBox (cells 12 apart around the middle).
const at = (c, r) => [20 + c * 12, 20 + r * 12]
const LAYOUTS = {
  1: [[1, 1]], 2: [[0, 1], [2, 1]], 3: [[0, 1], [1, 1], [2, 1]],
  4: [[0, 0], [2, 0], [0, 2], [2, 2]], 5: [[0, 0], [2, 0], [1, 1], [0, 2], [2, 2]],
  6: [[0, 0], [1, 0], [2, 0], [0, 2], [1, 2], [2, 2]],
  9: [[0, 0], [1, 0], [2, 0], [0, 1], [1, 1], [2, 1], [0, 2], [1, 2], [2, 2]]
}
const modules = (count, fill) => LAYOUTS[count].map(([c, r]) => { const [x, y] = at(c, r); return '<rect x="' + (x - 4.5) + '" y="' + (y - 4.5) + '" width="9" height="9" rx="2.2" fill="' + fill + '"/>' }).join('')
const svg = (body) => '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' + body + '</svg>\n'
TIERS.forEach(([id, color], tier) => {
  let body
  if (tier <= 2) body = '<circle cx="32" cy="32" r="25" fill="none" stroke="' + color + '" stroke-width="5"/>' + modules(tier + 1, color)
  else if (tier <= 6) body = '<rect x="7" y="7" width="50" height="50" rx="13" fill="none" stroke="' + color + '" stroke-width="5"/>' + modules([4, 5, 6, 9][tier - 3], color)
  else {
    const mask = '<mask id="m"><rect width="64" height="64" fill="#fff"/>' + modules(9, '#000') + '</mask>'
    const plate = '<rect x="11" y="11" width="42" height="42" rx="10" fill="' + color + '" mask="url(#m)"/>'
    const frames = ['', '<rect x="4" y="4" width="56" height="56" rx="16" fill="none" stroke="' + color + '" stroke-width="3.5"/>',
      '<rect x="4" y="4" width="56" height="56" rx="16" fill="none" stroke="' + color + '" stroke-width="3.5"/><path d="M32 0v6M32 58v6M0 32h6M58 32h6" stroke="' + color + '" stroke-width="3.5" stroke-linecap="round"/>'][tier - 7]
    body = mask + plate + frames
  }
  fs.writeFileSync(out + '/tiers/' + id + '.svg', svg(body))
})
// Medals for the top three: a disc for first, a thick ring for second, a thin ring for third; the place is written over them.
;[['gold', '#E1B847', 'disc'], ['silver', '#AEB8C6', 'ring'], ['bronze', '#C07B4A', 'thin']].forEach(([id, color, kind]) => {
  const body = kind === 'disc' ? '<circle cx="32" cy="32" r="28" fill="' + color + '"/>'
    : '<circle cx="32" cy="32" r="' + (kind === 'ring' ? 25.5 : 27) + '" fill="' + color + '" fill-opacity="0.16" stroke="' + color + '" stroke-width="' + (kind === 'ring' ? 5 : 2.5) + '"/>'
  fs.writeFileSync(out + '/trophies/' + id + '.svg', svg(body))
})
console.log('ok')
