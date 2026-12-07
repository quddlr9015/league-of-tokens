// Follows the system's light or dark appearance, as the plugin's panel does with Orca's.
const query = matchMedia('(prefers-color-scheme: dark)')
const apply = () => document.documentElement.classList.toggle('dark', query.matches)
apply()
query.addEventListener('change', apply)
