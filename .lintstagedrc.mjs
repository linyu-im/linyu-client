// lint-staged.config.js
import path from 'node:path'

export default {
  // JS/TS/JSON 文件（排除不需要的目录和 .d.ts 文件）
  '*.{js,jsx,ts,tsx,json}': (filenames) => {
    const filteredFiles = filenames.filter(
        (f) =>
            !f.includes('src-tauri/') &&
            !f.includes('public/') &&
            !f.endsWith('.d.ts') &&
            !f.includes('.vscode/')
    )
    return filteredFiles.length > 0
        ? `biome check --write --unsafe ${filteredFiles
            .map((f) => path.relative(process.cwd(), f))
            .join(' ')}`
        : 'echo "No JS/TS/JSON files to check"'
  },

  // Prettier 处理 Vue 模板和样式，脚本以项目的 Biome 检查为准。
  '*.vue': ['prettier --write', 'biome check --write --unsafe'],

  // Rust 文件：使用 cargo fmt
  'src-tauri/**/*.rs': () => 'cargo fmt --manifest-path src-tauri/Cargo.toml'
}
