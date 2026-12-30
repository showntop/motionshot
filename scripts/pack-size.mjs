#!/usr/bin/env node
// 打包体积守卫:对每个可发布的包跑 npm pack,总体积或单包体积超阈值即失败(退出码 1)。
//   pnpm guard:pack   或   node scripts/pack-size.mjs(不依赖安装,checkout 后就能跑)
// 阈值在 scripts/pack-size.config.json:maxTotalBytes 管九个包的压缩包总和,
//   maxPackageBytes 管单个包,packages 里可以给大包单独放宽(@motionshot/agent、@motionshot/studio 目前最大)。
// 实现用 npm pack --dry-run --json:数字与真实 npm pack 一致,只是不写出 .tgz;private 的包不发布,跳过。
// 阈值是 2026-12-30 的实测(总 621 KB、最大单包 250 KB)加约 25~30% 余量定的。
// 超了怎么办:先试着把体积减下来(字体、第三方库、测试文件不该进包就别放进 files);
//   确实要变大,就改配置文件单独提交,提交说明写清为什么变大、为什么减不下来。
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const here = import.meta.dirname
const root = join(here, '..')
const config = JSON.parse(readFileSync(join(here, 'pack-size.config.json'), 'utf8'))

const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`

const packages = readdirSync(join(root, 'packages'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => {
    const manifest = JSON.parse(readFileSync(join(root, 'packages', entry.name, 'package.json'), 'utf8'))
    return manifest.private ? null : { dir: entry.name, name: manifest.name }
  })
  .filter(Boolean)

const sizes = []
for (const pkg of packages) {
  const pack = spawnSync('npm', ['pack', '--dry-run', '--json'], { cwd: join(root, 'packages', pkg.dir), encoding: 'utf8' })
  if (pack.status !== 0) {
    console.error(`npm pack 失败:${pkg.name}\n${(pack.stderr || '').split('\n').slice(-5).join('\n')}`)
    process.exit(1)
  }
  const tarball = JSON.parse(pack.stdout)[0]
  sizes.push({ ...pkg, bytes: tarball.size })
}

sizes.sort((a, b) => b.bytes - a.bytes)
console.log('npm pack 体积(压缩包):')
for (const pkg of sizes) console.log(`  ${pkg.name.padEnd(26)} ${kb(pkg.bytes).padStart(10)}`)
const total = sizes.reduce((sum, pkg) => sum + pkg.bytes, 0)
console.log(`  ${'合计'.padEnd(26)} ${kb(total).padStart(10)}`)

const failures = []
for (const pkg of sizes) {
  const limit = config.packages?.[pkg.name] ?? config.maxPackageBytes
  if (pkg.bytes > limit) failures.push(`单包超阈值:${pkg.name} ${kb(pkg.bytes)} > ${kb(limit)}`)
}
if (total > config.maxTotalBytes) failures.push(`总体积超阈值:${kb(total)} > ${kb(config.maxTotalBytes)}`)

if (failures.length > 0) {
  console.error(`\n打包体积守卫未过(${failures.length} 项):`)
  for (const failure of failures) console.error(`  - ${failure}`)
  console.error('先试着减体积(检查各包 package.json 的 files 字段);确实要放宽,就改 scripts/pack-size.config.json 并单独提交,提交说明写清理由(见 scripts/pack-size.mjs 顶部注释)。')
  process.exit(1)
}
console.log(`守卫通过:总体积与单包都在阈值内(总阈值 ${kb(config.maxTotalBytes)},单包缺省阈值 ${kb(config.maxPackageBytes)})。`)
