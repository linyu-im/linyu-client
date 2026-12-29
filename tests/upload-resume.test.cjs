const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const ts = require('typescript')

test('resuming an edited same-size file uses only chunks belonging to its new content', async () => {
  const source = readFileSync(join(__dirname, '../src/utils/file/spaceUploadManager.ts'), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  })
  const task = {
    id: 'upload',
    userId: 'a',
    filePath: 'sample.dat',
    fileName: 'sample.dat',
    fileSize: 6000000,
    parentId: 'root',
    status: 'paused',
    fileHash: 'previous',
    progress: 50
  }
  const store = {
    tasks: [task],
    patchTask: (_, patch) => Object.assign(task, patch),
    bumpCompletedVersion: () => {},
    getUploadParallelLimit: () => 1
  }
  let upload
  const deps = {
    '@/stores/user/user': { useUserStore: () => ({ authInfo: { userId: 'a' } }) },
    '@/db/spaceUpload': { updateSpaceUpload: async () => {} },
    '@/stores/cloudDrive/spaceUpload': { useSpaceUploadStore: () => store },
    '@/stores/app/appSettings': { useAppSettingsStore: () => ({ notifications: { driveSound: false } }) },
    '@/utils/file/filePick': { normalizeFileSize: Number, statFileSize: async () => 6000000 },
    '@tauri-apps/plugin-fs': { exists: async () => true },
    '@/utils/common/sound': {},
    '@/utils/file/spaceFileUpload': {
      computeSpaceFileIdentity: async () => ({ fileHash: 'current', sourceVersion: 'checked-version' }),
      checkSpaceFileUpload: async ({ fileHash, sourceVersion }) => ({
        uploaded: false,
        fileHash,
        sourceVersion,
        skipChunks: fileHash === 'previous' ? [0] : []
      }),
      uploadSpaceFileChunks: async (params) => {
        upload = params
        return 'saved'
      },
      isUploadCancelledError: () => false
    }
  }
  const manager = {}
  new Function('require', 'exports', outputText)((id) => deps[id], manager)
  await manager.resumeSpaceUpload(task.id)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(task.status, 'completed')
  assert.equal(upload.fileHash, 'current')
  assert.equal(upload.sourceVersion, 'checked-version')
  assert.deepEqual(upload.skipChunks, [])
})
