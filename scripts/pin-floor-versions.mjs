// CI only: rewrites the package.json of the current directory so that an install
// resolves the lowest versions the package declares. Do not commit the result.
import { readFileSync, writeFileSync } from 'node:fs'

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))

// Ranges are written lowest first, so the first version in the string is the floor.
const floor = (range) => {
  const match = /\d+\.\d+\.\d+/.exec(range ?? '')
  if (!match) throw new Error(`No floor version in range: ${range}`)
  return match[0]
}

for (const name of Object.keys(pkg.devDependencies)) {
  if (name === 'payload' || name.startsWith('@payloadcms/')) {
    pkg.devDependencies[name] = floor(pkg.peerDependencies.payload)
  }
}
for (const name of ['next', 'react', 'react-dom']) {
  pkg.devDependencies[name] = floor(pkg.peerDependencies[name])
}
pkg.dependencies['sanitize-html'] = floor(pkg.dependencies['sanitize-html'])

writeFileSync('package.json', `${JSON.stringify(pkg, null, 2)}\n`)
