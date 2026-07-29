import * as fs from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import lockfile from "proper-lockfile";
import { parseDotenv, updateDotenvContent } from "./dotenv.mjs";
import { stripJsonComments } from "./jsonc.mjs";

const newBackupMarker = ".abelworkflow.bak.";
const newBackupSuffixPattern = /^\d+-\d+-\d{10,}$/u;
let uniqueFileIndex = 0;

function nextUniqueSuffix() {
  uniqueFileIndex += 1;
  return `${Date.now()}-${process.pid}-${String(uniqueFileIndex).padStart(10, "0")}`;
}

function isMissing(error) {
  return error?.code === "ENOENT";
}

function isPosix() {
  return process.platform !== "win32";
}

function assertPlainObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must contain a JSON object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) {
    throw new TypeError(`${label} must contain a JSON object`);
  }
  return value;
}

async function assertSafeFilePath(path, safeRoot) {
  if (!safeRoot) return;
  const root = resolve(safeRoot);
  const target = resolve(path);
  const relativePath = relative(root, target);
  if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    throw new Error(`Unsafe config path outside root: ${path}`);
  }

  const segments = relativePath.split(sep);
  let current = root;
  for (const segment of segments.slice(0, -1)) {
    current = join(current, segment);
    try {
      const currentStat = await fs.lstat(current);
      if (currentStat.isSymbolicLink() || !currentStat.isDirectory()) {
        throw new Error(`Unsafe config parent: ${current}`);
      }
    } catch (error) {
      if (isMissing(error)) break;
      throw error;
    }
  }

  try {
    const targetStat = await fs.lstat(target);
    if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
      throw new Error(`Unsafe config file: ${target}`);
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

async function pathExists(path) {
  try {
    await fs.lstat(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function pathTargetExists(path) {
  try {
    await fs.stat(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function repairSensitiveMode(path) {
  if (!isPosix()) return false;
  const current = await fs.lstat(path);
  if (!current.isFile()) {
    throw new Error(`Refusing sensitive file access through non-regular path: ${path}`);
  }
  if ((current.mode & 0o777) === 0o600) return false;
  await fs.chmod(path, 0o600);
  return true;
}

async function readFileWithOptions(path, {
  fallback,
  sensitive = false,
  hasFallback = true,
  safeRoot
} = {}) {
  try {
    await assertSafeFilePath(path, safeRoot);
    if (sensitive) await assertSensitiveRegularIfPresent(path);
    const content = await fs.readFile(path, "utf8");
    if (sensitive) await repairSensitiveMode(path);
    return content;
  } catch (error) {
    if (isMissing(error) && hasFallback) return fallback;
    throw error;
  }
}

async function assertSensitiveRegularIfPresent(path) {
  try {
    const targetStat = await fs.lstat(path);
    if (!targetStat.isFile()) {
      throw new Error(`Refusing sensitive file access through non-regular path: ${path}`);
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

function parseJsonAtPath(path, content, jsonc = false) {
  try {
    return JSON.parse(jsonc ? stripJsonComments(content) : content);
  } catch (error) {
    const format = jsonc ? "JSONC" : "JSON";
    throw new SyntaxError(`Invalid ${format} in ${path}: ${error.message}`, { cause: error });
  }
}

async function readJsonFileSafe(path, fallback = {}, options = {}) {
  const content = await readFileWithOptions(path, {
    fallback: null,
    sensitive: options.sensitive,
    safeRoot: options.safeRoot
  });
  return content === null ? fallback : parseJsonAtPath(path, content);
}

async function readJsoncFileSafe(path, fallback = {}, options = {}) {
  const content = await readFileWithOptions(path, {
    fallback: null,
    sensitive: options.sensitive,
    safeRoot: options.safeRoot
  });
  return content === null ? fallback : parseJsonAtPath(path, content, true);
}

async function listNewBackups(targetPath) {
  const directory = dirname(targetPath);
  const prefix = `${targetPath.slice(directory.length + 1)}${newBackupMarker}`;
  let names;
  try {
    names = await fs.readdir(directory);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  return names.filter((name) => (
    name.startsWith(prefix) && newBackupSuffixPattern.test(name.slice(prefix.length))
  )).sort();
}

async function pruneNewBackups(targetPath, backupLimit) {
  if (!Number.isInteger(backupLimit) || backupLimit < 0) {
    throw new TypeError("backupLimit must be a non-negative integer");
  }
  const names = await listNewBackups(targetPath);
  const removeCount = Math.max(0, names.length - backupLimit);
  await Promise.all(names.slice(0, removeCount).map((name) => fs.rm(join(dirname(targetPath), name), {
    recursive: true,
    force: true
  })));
}

async function createBackupPath(targetPath) {
  while (true) {
    const backupPath = `${targetPath}${newBackupMarker}${nextUniqueSuffix()}`;
    if (!(await pathExists(backupPath))) return backupPath;
  }
}

async function copyBackup(targetPath, { sensitive = false, backupLimit = 3 } = {}) {
  if (backupLimit === 0 || !(await pathExists(targetPath))) return null;
  if (sensitive) await assertSensitiveRegularIfPresent(targetPath);
  const backupPath = await createBackupPath(targetPath);
  await fs.cp(targetPath, backupPath, { recursive: true, force: false, errorOnExist: true });
  if (sensitive && isPosix()) await fs.chmod(backupPath, 0o600);
  await pruneNewBackups(targetPath, backupLimit);
  return backupPath;
}

async function writeText(path, content, options = {}) {
  const {
    sensitive = false,
    backupLimit = 3,
    mode: requestedMode,
    renameFile = fs.rename
  } = options;
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(String(content));
  let previous = null;
  let previousMode;
  let exists = true;
  let permissionRepaired = false;

  await assertSafeFilePath(path, options.safeRoot);
  if (sensitive) await assertSensitiveRegularIfPresent(path);
  try {
    previous = await fs.readFile(path);
    previousMode = (await fs.stat(path)).mode & 0o777;
  } catch (error) {
    if (!isMissing(error)) throw error;
    exists = false;
  }

  if (exists && sensitive) {
    permissionRepaired = await repairSensitiveMode(path);
    previousMode = 0o600;
  } else if (exists && requestedMode !== undefined && isPosix() && previousMode !== requestedMode) {
    await fs.chmod(path, requestedMode);
    previousMode = requestedMode;
    permissionRepaired = true;
  }

  if (exists && previous.equals(bytes)) {
    return { status: permissionRepaired ? "permission-repaired" : "unchanged", backupPath: null };
  }

  await fs.mkdir(dirname(path), { recursive: true, mode: sensitive ? 0o700 : 0o777 });
  const tempPath = join(dirname(path), `.${path.slice(dirname(path).length + 1)}.abelworkflow.tmp.${nextUniqueSuffix()}`);
  const mode = sensitive ? 0o600 : (requestedMode ?? previousMode ?? 0o644);
  let backupPath = null;
  try {
    await fs.writeFile(tempPath, bytes, { flag: "wx", mode });
    if (isPosix()) await fs.chmod(tempPath, mode);
    if (exists) backupPath = await copyBackup(path, { sensitive, backupLimit });
    await renameFile(tempPath, path);
    return { status: exists ? "updated" : "created", backupPath };
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function snapshotFile(path, options) {
  await assertSafeFilePath(path, options.safeRoot);
  try {
    const targetStat = await fs.lstat(path);
    if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
      throw new Error(`Unsafe config file: ${path}`);
    }
    return {
      content: await fs.readFile(path),
      exists: true,
      mode: targetStat.mode & 0o777
    };
  } catch (error) {
    if (isMissing(error)) return { content: null, exists: false, mode: undefined };
    throw error;
  }
}

async function restoreSnapshot(path, snapshot, options) {
  await assertSafeFilePath(path, options.safeRoot);
  if (!snapshot.exists) {
    try {
      const current = await fs.lstat(path);
      if (current.isSymbolicLink() || !current.isFile()) {
        throw new Error(`Unsafe config file during rollback: ${path}`);
      }
      await fs.unlink(path);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    return;
  }

  const tempPath = join(dirname(path), `.${path.slice(dirname(path).length + 1)}.abelworkflow.rollback.${nextUniqueSuffix()}`);
  try {
    await fs.writeFile(tempPath, snapshot.content, { flag: "wx", mode: snapshot.mode });
    if (isPosix()) await fs.chmod(tempPath, snapshot.mode);
    await fs.rename(tempPath, path);
    if (isPosix()) await fs.chmod(path, snapshot.mode);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function withFileTransaction(files, action) {
  const descriptors = [...files]
    .map((file) => ({ ...file, path: resolve(file.path) }))
    .sort((left, right) => left.path.localeCompare(right.path));
  if (new Set(descriptors.map(({ path }) => path)).size !== descriptors.length) {
    throw new Error("Transaction paths must be unique");
  }

  const releases = [];
  const snapshots = new Map();
  const touched = new Set();
  try {
    for (const descriptor of descriptors) {
      await assertSafeFilePath(descriptor.path, descriptor.safeRoot);
      await fs.mkdir(dirname(descriptor.path), {
        recursive: true,
        mode: descriptor.sensitive ? 0o700 : 0o777
      });
      await assertSafeFilePath(descriptor.path, descriptor.safeRoot);
      releases.push(await lockfile.lock(descriptor.path, {
        realpath: false,
        retries: descriptor.retries ?? {
          retries: 10,
          factor: 2,
          minTimeout: 25,
          maxTimeout: 1000,
          randomize: true
        },
        lockfilePath: `${descriptor.path}.lock`
      }));
    }
    for (const descriptor of descriptors) {
      snapshots.set(descriptor.path, await snapshotFile(descriptor.path, descriptor));
    }

    const descriptorMap = new Map(descriptors.map((descriptor) => [descriptor.path, descriptor]));
    const transaction = {
      readJson(path, fallback = {}, { jsonc = false } = {}) {
        const absolutePath = resolve(path);
        const snapshot = snapshots.get(absolutePath);
        if (!snapshot) throw new Error(`Path is not part of transaction: ${path}`);
        return snapshot.exists
          ? parseJsonAtPath(absolutePath, snapshot.content.toString("utf8"), jsonc)
          : fallback;
      },
      readText(path, fallback = "") {
        const snapshot = snapshots.get(resolve(path));
        if (!snapshot) throw new Error(`Path is not part of transaction: ${path}`);
        return snapshot.exists ? snapshot.content.toString("utf8") : fallback;
      },
      async writeText(path, content, overrides = {}) {
        const absolutePath = resolve(path);
        const descriptor = descriptorMap.get(absolutePath);
        if (!descriptor) throw new Error(`Path is not part of transaction: ${path}`);
        const { writer = writeText, ...writeOptions } = overrides;
        touched.add(absolutePath);
        return writer(absolutePath, content, { ...descriptor, ...writeOptions });
      },
      async writeJson(path, value, overrides = {}) {
        return this.writeText(path, `${JSON.stringify(value, null, 2)}\n`, overrides);
      }
    };

    try {
      return await action(transaction);
    } catch (error) {
      const rollbackErrors = [];
      for (const descriptor of [...descriptors].reverse()) {
        if (!touched.has(descriptor.path)) continue;
        try {
          await restoreSnapshot(descriptor.path, snapshots.get(descriptor.path), descriptor);
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (rollbackErrors.length) {
        throw new AggregateError([error, ...rollbackErrors], "Transaction failed and rollback was incomplete", {
          cause: error
        });
      }
      throw error;
    }
  } finally {
    for (const release of releases.reverse()) {
      await release().catch(() => {});
    }
  }
}

async function writeJson(path, value, options = {}) {
  await readJsonFileSafe(path, {}, options);
  return writeText(path, `${JSON.stringify(value, null, 2)}\n`, options);
}

async function backupIfNeeded(targetPath, options = {}) {
  if (!(await pathExists(targetPath))) return null;
  const backupLimit = options.backupLimit ?? 3;
  if (backupLimit === 0) return null;
  const backupPath = await createBackupPath(targetPath);
  await fs.rename(targetPath, backupPath);
  if (options.sensitive && isPosix()) await fs.chmod(backupPath, 0o600);
  await pruneNewBackups(targetPath, backupLimit);
  return backupPath;
}

async function readDotenvFile(path, options = {}) {
  const content = await readFileWithOptions(path, {
    fallback: "",
    sensitive: options.sensitive,
    safeRoot: options.safeRoot
  });
  return parseDotenv(content);
}

async function updateDotenvFile(path, updates, options = {}) {
  const content = await readFileWithOptions(path, {
    fallback: "",
    sensitive: options.sensitive,
    safeRoot: options.safeRoot
  });
  return writeText(path, updateDotenvContent(content, updates), options);
}

export {
  assertPlainObject,
  assertSafeFilePath,
  backupIfNeeded,
  pathExists,
  pathTargetExists,
  readDotenvFile,
  readJsonFileSafe,
  readJsoncFileSafe,
  updateDotenvFile,
  withFileTransaction,
  writeJson,
  writeText
};
