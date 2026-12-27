/**
 * Config load / mtime validation / serialized atomic persistence (Layer 2 Core).
 * Delegates config normalization, member migration and patching to `config.ts`.
 */
import { stat } from "node:fs/promises"
import type { TeamConfig } from "../../shared/types.js"
import {
  applyConfigPatch,
  backupConfigFile,
  migrateConfigMembers,
  normalizeConfig,
} from "../config.js"
import { setFeatureRuntimeOverrides } from "../features.js"
import { atomicWriteJson, formatError, readJsonFile } from "../util.js"

export interface ConfigLoadResult {
  config: TeamConfig
  stamp: number
  exists: boolean
  migrated: boolean
}

export interface ConfigStoreOptions {
  configFile: string
  assertWritable: () => void
}

async function mtimeOf(file: string): Promise<number> {
  try {
    return (await stat(file)).mtimeMs
  } catch {
    return 0
  }
}

/** Read JSON paired with the mtime of the bytes actually read; retry atomic renames. */
async function readWithStamp<T>(file: string): Promise<{ value: T | null; stamp: number }> {
  let value: T | null = null
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const before = await mtimeOf(file)
    value = await readJsonFile<T>(file)
    const after = await mtimeOf(file)
    if (before === after) return { value, stamp: after }
  }
  return { value, stamp: 0 }
}

export class ConfigStore {
  readonly cF: string
  config: TeamConfig = normalizeConfig(null)
  stamp = 0
  private wq: Promise<void> = Promise.resolve()
  private readonly cW: () => void

  constructor(options: ConfigStoreOptions) {
    this.cF = options.configFile
    this.cW = options.assertWritable
  }

  /** Initial load; member migration is idempotent and backed up once. */
  async load(): Promise<ConfigLoadResult> {
    const { value: raw, stamp } = await readWithStamp<unknown>(this.cF)
    const migration = migrateConfigMembers(raw)
    if (migration.migrated) {
      const backup = await backupConfigFile(this.cF).catch(() => null)
      process.stderr.write(
        `cli-team-console: config migrated; generated ${migration.addedMemberIds.length} default team member(s)` +
          `${backup ? `; backup=${backup}` : ""}\n`,
      )
    }
    this.config = migration.config
    setFeatureRuntimeOverrides(this.config.featureOverrides)
    this.stamp = stamp
    return { config: this.config, stamp, exists: raw !== null, migrated: migration.migrated }
  }

  markStamp(stamp: number): void {
    this.stamp = stamp
  }

  /** Reload only when an external writer bumped the config mtime. */
  async refresh(): Promise<boolean> {
    const current = await mtimeOf(this.cF)
    if (current <= this.stamp) return false
    const { value, stamp: readStamp } = await readWithStamp<unknown>(this.cF)
    if (readStamp <= this.stamp) return false
    this.config = normalizeConfig(value)
    setFeatureRuntimeOverrides(this.config.featureOverrides)
    this.stamp = readStamp
    return true
  }

  getConfig(): TeamConfig {
    return this.config
  }

  async setConfig(next: TeamConfig): Promise<TeamConfig> {
    this.cW()
    this.config = normalizeConfig(next)
    setFeatureRuntimeOverrides(this.config.featureOverrides)
    await this.persist()
    return this.config
  }

  async patchConfig(patch: unknown): Promise<TeamConfig> {
    this.cW()
    return this.setConfig(applyConfigPatch(this.config, patch))
  }

  /** Serialized atomic write chain; the chain absorbs errors, the returned promise rejects. */
  async persist(): Promise<void> {
    this.cW()
    const write = this.wq
      .catch(() => undefined)
      .then(() => atomicWriteJson(this.cF, this.config))
    this.wq = write.catch((error) => {
      process.stderr.write(`cli-team-console: cannot persist config: ${formatError(error)}\n`)
    })
    await write
    this.stamp = await mtimeOf(this.cF)
  }
}
