import type { Database } from './connection'
import { closeDbConnection, getDb } from './connection'

export { getDb }

let schemaReadyPromise: Promise<void> | null = null

/**
 * 初始化数据库表结构（仅登录成功时调用，各窗口启动不再执行）
 */
export async function initDatabase(): Promise<void> {
  if (schemaReadyPromise) {
    return schemaReadyPromise
  }

  schemaReadyPromise = (async () => {
    const db = await getDb()
    await ensureSchema(db)
  })().catch((error) => {
    schemaReadyPromise = null
    throw error
  })

  return schemaReadyPromise
}

const messageSchema = `(
      id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      from_id TEXT NOT NULL,
      to_id TEXT NOT NULL,
      msg_type TEXT,
      from_type TEXT,
      is_show_time INTEGER DEFAULT 0,
      content TEXT,
      status TEXT,
      scene_type TEXT NOT NULL,
      quote_msg_id TEXT,
      keyword_content TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      fail_reason TEXT,
      client_msg_id TEXT,
      local_ext TEXT,
      deleted_at TEXT,
      PRIMARY KEY (user_id, id)
    )`

async function ensureMessageSchema(db: Database): Promise<void> {
  await db.execute(`CREATE TABLE IF NOT EXISTS t_message ${messageSchema}`)
  const columns = await db.select<{ name: string; pk: number }[]>('PRAGMA table_info(t_message)')
  if (!columns.some((column) => column.name === 'user_id' && column.pk === 1)) {
    // 单次 execute 使事务始终在同一条 SQLite 连接上执行。显式列名兼容旧版列顺序。
    const names = columns.map(({ name }) => `"${name.replace(/"/g, '""')}"`).join(', ')
    try {
      await db.execute(`
        BEGIN IMMEDIATE;
        CREATE TABLE t_message_migrating ${messageSchema};
        INSERT INTO t_message_migrating (${names}) SELECT ${names} FROM t_message;
        DROP TABLE t_message;
        ALTER TABLE t_message_migrating RENAME TO t_message;
        COMMIT;
      `)
    } catch (error) {
      // 关闭连接池，让失败的迁移回滚，下一次登录可以重试。
      await closeDbConnection()
      throw error
    }
  } else if (!columns.some((column) => column.name === 'client_msg_id')) {
    await db.execute('ALTER TABLE t_message ADD COLUMN client_msg_id TEXT')
  }
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_message_client_id
    ON t_message(user_id, session_id, client_msg_id) WHERE client_msg_id IS NOT NULL`)
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_message_unconfirmed
    ON t_message(user_id) WHERE status = 'sending' AND id GLOB 'local-*' AND deleted_at IS NULL`)
  // 发送窗口和主窗可能各用一条 SQLite 连接。回执与待确认/失败占位的取舍随写入一起提交。
  await db.execute(`CREATE TRIGGER IF NOT EXISTS skip_confirmed_local_send
    BEFORE INSERT ON t_message
    WHEN NEW.status IN ('sending','failed') AND NEW.id GLOB 'local-*' AND NEW.from_id = NEW.user_id
      AND EXISTS (SELECT 1 FROM t_message
        WHERE user_id = NEW.user_id AND session_id = NEW.session_id AND from_id = NEW.from_id
          AND client_msg_id = NEW.id AND id NOT GLOB 'local-*' AND status IS NOT 'failed')
    BEGIN
      SELECT RAISE(IGNORE);
    END`)
  await db.execute(`CREATE TRIGGER IF NOT EXISTS clear_confirmed_local_send
    AFTER INSERT ON t_message
    WHEN NEW.from_id = NEW.user_id AND NEW.client_msg_id GLOB 'local-*'
      AND NEW.id NOT GLOB 'local-*' AND NEW.status IS NOT 'failed'
    BEGIN
      DELETE FROM t_message WHERE user_id = NEW.user_id AND session_id = NEW.session_id
        AND from_id = NEW.from_id AND id = NEW.client_msg_id AND status IN ('sending','failed');
    END`)
  await db.execute('DROP TRIGGER IF EXISTS skip_confirmed_local_failure')
  await db.execute('DROP TRIGGER IF EXISTS clear_confirmed_local_failure')
  await db.execute(`
    CREATE TABLE IF NOT EXISTS t_message_sync (
      user_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      since_msg_id TEXT NOT NULL,
      PRIMARY KEY (user_id, session_id)
    )
  `)
}

async function ensureSchema(db: Database): Promise<void> {
  await ensureMessageSchema(db)

  // 创建索引
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_t_message_session_id ON t_message(session_id)`)
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_t_message_user_id ON t_message(user_id)`)
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_t_message_from_id ON t_message(from_id)`)
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_t_message_to_id ON t_message(to_id)`)
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_t_message_session_created ON t_message(session_id, created_at DESC)`)
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_t_message_user_session_created ON t_message(user_id, session_id, created_at DESC)`
  )
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_t_message_session_type_created ON t_message(session_id, msg_type, created_at DESC)`
  )

  // 网盘上传记录表（按 user_id 隔离）
  await db.execute(`
    CREATE TABLE IF NOT EXISTS t_space_upload (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL,
      file_name TEXT NOT NULL,
      file_path TEXT NOT NULL,
      file_size INTEGER NOT NULL,
      file_hash TEXT,
      parent_id TEXT NOT NULL,
      parent_path TEXT NOT NULL,
      status TEXT NOT NULL,
      progress REAL DEFAULT 0,
      error_msg TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    )
  `)
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_t_space_upload_user_id ON t_space_upload(user_id)`)
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_t_space_upload_user_status ON t_space_upload(user_id, status)`)
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_t_space_upload_user_created ON t_space_upload(user_id, created_at DESC)`
  )

  // 网盘下载记录表（按 user_id 隔离）
  await db.execute(`
    CREATE TABLE IF NOT EXISTS t_space_download (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL,
      space_file_id TEXT NOT NULL,
      file_name TEXT NOT NULL,
      download_url TEXT NOT NULL,
      save_path TEXT NOT NULL,
      source_path TEXT NOT NULL,
      file_size INTEGER NOT NULL,
      loaded_bytes INTEGER DEFAULT 0,
      status TEXT NOT NULL,
      progress REAL DEFAULT 0,
      error_msg TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    )
  `)
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_t_space_download_user_id ON t_space_download(user_id)`)
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_t_space_download_user_status ON t_space_download(user_id, status)`)
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_t_space_download_user_created ON t_space_download(user_id, created_at DESC)`
  )

  // 网盘最近访问（按 user_id 隔离，按预览时间排序）
  await db.execute(`
    CREATE TABLE IF NOT EXISTS t_space_recent_access (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL,
      space_file_id TEXT NOT NULL,
      file_name TEXT NOT NULL,
      file_type TEXT,
      file_size INTEGER DEFAULT 0,
      physical_storage_path TEXT,
      parent_id TEXT,
      path TEXT,
      previewed_at TEXT NOT NULL,
      UNIQUE(user_id, space_file_id)
    )
  `)
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_t_space_recent_access_user_id ON t_space_recent_access(user_id)`)
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_t_space_recent_access_user_previewed ON t_space_recent_access(user_id, previewed_at DESC)`
  )

  // 插件安装记录（按 user_id 隔离）
  await db.execute(`
    CREATE TABLE IF NOT EXISTS t_plugin_installation (
      user_id TEXT NOT NULL,
      id TEXT NOT NULL,
      application_id TEXT,
      name TEXT NOT NULL,
      version TEXT NOT NULL,
      description TEXT NOT NULL,
      author TEXT NOT NULL,
      icon_url TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      source TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      installed_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      root_path TEXT NOT NULL,
      package_sha256 TEXT NOT NULL DEFAULT '',
      signature_status TEXT NOT NULL DEFAULT 'unverified',
      development_path TEXT,
      manifest_json TEXT NOT NULL,
      grants_json TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY (user_id, id)
    )
  `)
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_t_plugin_installation_user_id ON t_plugin_installation(user_id)`)

  // 插件 KV 存储（按 plugin_id + user_id 隔离）
  await db.execute(`
    CREATE TABLE IF NOT EXISTS t_plugin_kv (
      plugin_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (plugin_id, user_id, key)
    )
  `)
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_t_plugin_kv_plugin_user ON t_plugin_kv(plugin_id, user_id)`)

  // 工作助手会话（按 user_id 隔离）
  await db.execute(`
    CREATE TABLE IF NOT EXISTS t_work_conversation (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      runtime_id TEXT NOT NULL,
      provider_id TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      workspace_path TEXT NOT NULL DEFAULT '',
      scope_mode TEXT NOT NULL DEFAULT 'chat',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `)
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_t_work_conversation_user_updated ON t_work_conversation(user_id, updated_at DESC)`
  )

  await db.execute(`
    CREATE TABLE IF NOT EXISTS t_work_message (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      run_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    )
  `)
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_t_work_message_user_conversation ON t_work_message(user_id, conversation_id, created_at ASC)`
  )

  await db.execute(`
    CREATE TABLE IF NOT EXISTS t_work_message_attachment (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      name TEXT NOT NULL,
      path TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
      size INTEGER NOT NULL DEFAULT 0,
      category TEXT NOT NULL DEFAULT 'other',
      created_at TEXT NOT NULL
    )
  `)
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_t_work_attachment_user_message ON t_work_message_attachment(user_id, message_id, created_at ASC)`
  )

  await db.execute(`
    CREATE TABLE IF NOT EXISTS t_work_step (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      title TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      sequence INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL,
      completed_at TEXT NOT NULL DEFAULT ''
    )
  `)
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_t_work_step_user_run ON t_work_step(user_id, conversation_id, run_id, sequence ASC)`
  )

  // 表情明细（全局目录，与后端 t_sticker 对齐）
  await db.execute(`
    CREATE TABLE IF NOT EXISTS t_sticker (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      icon_url TEXT,
      type TEXT,
      icon_value TEXT,
      sticker_pack_id TEXT NOT NULL,
      created_at TEXT,
      updated_at TEXT,
      deleted_at TEXT
    )
  `)
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_t_sticker_pack_id ON t_sticker(sticker_pack_id)`)

  // 表情分组
  await db.execute(`
    CREATE TABLE IF NOT EXISTS t_sticker_pack (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      pack_icon_url TEXT,
      created_at TEXT,
      updated_at TEXT,
      deleted_at TEXT
    )
  `)

  // 心情列表
  await db.execute(`
    CREATE TABLE IF NOT EXISTS t_emotion (
      id TEXT PRIMARY KEY NOT NULL,
      emotion_name TEXT NOT NULL,
      url TEXT NOT NULL,
      type TEXT,
      created_at TEXT,
      updated_at TEXT,
      deleted_at TEXT
    )
  `)
}

/**
 * 关闭数据库连接
 */
export async function closeDatabase(): Promise<void> {
  await closeDbConnection()
  schemaReadyPromise = null
}

// 导出所有数据库操作
export * from './message'
export * from './spaceUpload'
export * from './spaceDownload'
export * from './spaceRecentAccess'
export * from './plugin'
export * from './workAssistant'
export * from './sticker'
export * from './emotion'
