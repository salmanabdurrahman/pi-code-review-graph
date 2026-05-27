/**
 * Typed graph repository over raw SQLite adapter.
 */

import type { SqliteAdapter } from "../sqlite/adapter";

/** Stored graph node shape for repository layer. */
export interface GraphNodeRecord {
  kind: string;
  name: string;
  qualifiedName: string;
  filePath: string;
  lineStart: number | null;
  lineEnd: number | null;
  language: string | null;
  parentName: string | null;
  params: string | null;
  returnType: string | null;
  isTest: boolean;
  fileHash: string | null;
  extraJson: string;
  updatedAt: number;
}

/** Stored graph edge shape for repository layer. */
export interface GraphEdgeRecord {
  kind: string;
  sourceQualified: string;
  targetQualified: string;
  filePath: string;
  line: number;
  confidence: number;
  confidenceTier: string;
  extraJson: string;
  updatedAt: number;
}

/** Basic graph stats used by status command. */
export interface GraphStats {
  nodeCount: number;
  edgeCount: number;
  lastUpdatedAt: number | null;
}

/** File hash/freshness metadata used by build and update commands. */
export interface GraphFileRecord {
  fileHash: string | null;
  updatedAt: number | null;
}

/** Repository API isolating SQL from command and parser layers. */
export class GraphStore {
  private readonly upsertNodeStatement;
  private readonly upsertEdgeStatement;
  private readonly deleteNodesByFileStatement;
  private readonly deleteEdgesByFileStatement;
  private readonly deleteStaleEdgesStatement;
  private readonly selectIndexedFilePathsStatement;
  private readonly selectNodesByFileStatement;
  private readonly selectEdgesBySourceStatement;
  private readonly selectEdgesByTargetStatement;
  private readonly selectNodeByQualifiedNameStatement;
  private readonly selectFileRecordStatement;
  private readonly selectDependentsStatement;
  private readonly selectEdgesByKindStatement;
  private readonly deletePackageBoundaryNodesStatement;
  private readonly deletePackageBoundaryEdgesStatement;
  private readonly searchNodesStatement;
  private readonly searchNodesFtsStatement?: ReturnType<SqliteAdapter["prepare"]>;
  private readonly rebuildFtsStatement?: ReturnType<SqliteAdapter["prepare"]>;
  private readonly statsStatement;
  private readonly upsertMetadataStatement;
  private readonly selectMetadataStatement;

  public constructor(private readonly database: SqliteAdapter) {
    this.upsertNodeStatement = database.prepare(`
      INSERT INTO nodes (
        kind, name, qualified_name, file_path, line_start, line_end, language,
        parent_name, params, return_type, is_test, file_hash, extra, updated_at
      ) VALUES (
        @kind, @name, @qualifiedName, @filePath, @lineStart, @lineEnd, @language,
        @parentName, @params, @returnType, @isTest, @fileHash, @extraJson, @updatedAt
      )
      ON CONFLICT(qualified_name) DO UPDATE SET
        kind = excluded.kind,
        name = excluded.name,
        file_path = excluded.file_path,
        line_start = excluded.line_start,
        line_end = excluded.line_end,
        language = excluded.language,
        parent_name = excluded.parent_name,
        params = excluded.params,
        return_type = excluded.return_type,
        is_test = excluded.is_test,
        file_hash = excluded.file_hash,
        extra = excluded.extra,
        updated_at = excluded.updated_at
    `);
    this.upsertEdgeStatement = database.prepare(`
      INSERT INTO edges (
        kind, source_qualified, target_qualified, file_path, line,
        confidence, confidence_tier, extra, updated_at
      ) VALUES (
        @kind, @sourceQualified, @targetQualified, @filePath, @line,
        @confidence, @confidenceTier, @extraJson, @updatedAt
      )
    `);
    this.deleteNodesByFileStatement = database.prepare("DELETE FROM nodes WHERE file_path = ?");
    this.deleteEdgesByFileStatement = database.prepare("DELETE FROM edges WHERE file_path = ?");
    this.deleteStaleEdgesStatement = database.prepare(
      "DELETE FROM edges WHERE source_qualified LIKE ? OR target_qualified LIKE ?",
    );
    this.selectIndexedFilePathsStatement = database.prepare(`
      SELECT file_path AS filePath FROM nodes
      WHERE kind <> 'Package'
      UNION
      SELECT file_path AS filePath FROM edges
      WHERE file_path NOT LIKE '%.json'
      ORDER BY filePath ASC
    `);
    this.selectNodesByFileStatement = database.prepare(`
      SELECT kind, name, qualified_name AS qualifiedName, file_path AS filePath,
        line_start AS lineStart, line_end AS lineEnd, language, parent_name AS parentName,
        params, return_type AS returnType, is_test AS isTest, file_hash AS fileHash,
        extra AS extraJson, updated_at AS updatedAt
      FROM nodes WHERE file_path = ? ORDER BY qualified_name ASC
    `);
    this.selectEdgesBySourceStatement = database.prepare(`
      SELECT kind, source_qualified AS sourceQualified, target_qualified AS targetQualified,
        file_path AS filePath, line, confidence, confidence_tier AS confidenceTier,
        extra AS extraJson, updated_at AS updatedAt
      FROM edges WHERE source_qualified = ? ORDER BY target_qualified ASC
    `);
    this.selectEdgesByTargetStatement = database.prepare(`
      SELECT kind, source_qualified AS sourceQualified, target_qualified AS targetQualified,
        file_path AS filePath, line, confidence, confidence_tier AS confidenceTier,
        extra AS extraJson, updated_at AS updatedAt
      FROM edges WHERE target_qualified = ? ORDER BY source_qualified ASC
    `);
    this.selectNodeByQualifiedNameStatement = database.prepare(`
      SELECT kind, name, qualified_name AS qualifiedName, file_path AS filePath,
        line_start AS lineStart, line_end AS lineEnd, language, parent_name AS parentName,
        params, return_type AS returnType, is_test AS isTest, file_hash AS fileHash,
        extra AS extraJson, updated_at AS updatedAt
      FROM nodes WHERE qualified_name = ?
    `);
    this.selectFileRecordStatement = database.prepare(`
      SELECT file_hash AS fileHash, MAX(updated_at) AS updatedAt
      FROM nodes
      WHERE file_path = ?
    `);
    this.selectDependentsStatement = database.prepare(`
      SELECT DISTINCT file_path AS filePath
      FROM edges
      WHERE kind = 'IMPORTS_FROM' AND target_qualified = ?
      ORDER BY file_path ASC
    `);
    this.selectEdgesByKindStatement = database.prepare(`
      SELECT kind, source_qualified AS sourceQualified, target_qualified AS targetQualified,
        file_path AS filePath, line, confidence, confidence_tier AS confidenceTier,
        extra AS extraJson, updated_at AS updatedAt
      FROM edges WHERE kind = ? ORDER BY source_qualified ASC, target_qualified ASC
    `);
    this.deletePackageBoundaryNodesStatement = database.prepare(
      "DELETE FROM nodes WHERE kind = 'Package'",
    );
    this.deletePackageBoundaryEdgesStatement = database.prepare(
      "DELETE FROM edges WHERE kind = 'DEPENDS_ON' OR (kind = 'EXPORTS' AND source_qualified LIKE 'package:%')",
    );
    this.searchNodesStatement = database.prepare(`
      SELECT kind, name, qualified_name AS qualifiedName, file_path AS filePath,
        line_start AS lineStart, line_end AS lineEnd, language, parent_name AS parentName,
        params, return_type AS returnType, is_test AS isTest, file_hash AS fileHash,
        extra AS extraJson, updated_at AS updatedAt
      FROM nodes
      WHERE name LIKE ? OR qualified_name LIKE ? OR file_path LIKE ?
      ORDER BY
        CASE WHEN name = ? THEN 0 WHEN name LIKE ? THEN 1 ELSE 2 END,
        qualified_name ASC
      LIMIT ?
    `);
    try {
      this.searchNodesFtsStatement = database.prepare(`
        SELECT n.kind, n.name, n.qualified_name AS qualifiedName, n.file_path AS filePath,
          n.line_start AS lineStart, n.line_end AS lineEnd, n.language, n.parent_name AS parentName,
          n.params, n.return_type AS returnType, n.is_test AS isTest, n.file_hash AS fileHash,
          n.extra AS extraJson, n.updated_at AS updatedAt
        FROM nodes_fts f
        JOIN nodes n ON n.id = f.rowid
        WHERE nodes_fts MATCH ?
        ORDER BY rank, n.qualified_name ASC
        LIMIT ?
      `);
      this.rebuildFtsStatement = database.prepare(
        "INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild')",
      );
    } catch {
      this.searchNodesFtsStatement = undefined;
      this.rebuildFtsStatement = undefined;
    }
    this.statsStatement = database.prepare(`
      SELECT
        (SELECT COUNT(*) FROM nodes) AS nodeCount,
        (SELECT COUNT(*) FROM edges) AS edgeCount,
        MAX(updated_at) AS lastUpdatedAt
      FROM nodes
    `);
    this.upsertMetadataStatement = database.prepare(`
      INSERT INTO metadata (key, value)
      VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);
    this.selectMetadataStatement = database.prepare(`
      SELECT value FROM metadata WHERE key = ?
    `);
  }

  /** Insert or update one graph node by qualified name. */
  public upsertNode(node: GraphNodeRecord): void {
    this.upsertNodeStatement.run({ ...node, isTest: node.isTest ? 1 : 0 } as Record<
      string,
      string | number | bigint | Uint8Array | null
    >);
  }

  /** Insert one graph edge. Caller clears file data before batch replace. */
  public upsertEdge(edge: GraphEdgeRecord): void {
    this.upsertEdgeStatement.run(
      edge as unknown as Record<string, string | number | bigint | Uint8Array | null>,
    );
  }

  /** Delete file-owned nodes and edges before incremental reinsert. */
  public removeFileData(filePath: string): void {
    this.deleteEdgesByFileStatement.run([filePath]);
    this.deleteNodesByFileStatement.run([filePath]);
  }

  /** Delete file-owned graph plus cross-file edges pointing at removed qualified names. */
  public removeDeletedFileData(filePath: string): void {
    this.deleteEdgesByFileStatement.run([filePath]);
    this.deleteStaleEdgesStatement.run([`${filePath}::%`, `${filePath}::%`]);
    this.deleteNodesByFileStatement.run([filePath]);
  }

  /** Return repo-relative file paths currently represented in graph storage. */
  public listIndexedFilePaths(): string[] {
    return this.selectIndexedFilePathsStatement
      .all<{ filePath: string }>()
      .map((row) => row.filePath);
  }

  /** Remove graph data for files absent from current eligible repo collection. */
  public removeFilesNotIn(eligibleFilePaths: Iterable<string>): string[] {
    const eligible = new Set(eligibleFilePaths);
    const removed: string[] = [];
    this.database.transaction(() => {
      for (const filePath of this.listIndexedFilePaths()) {
        if (eligible.has(filePath)) continue;
        this.removeDeletedFileData(filePath);
        removed.push(filePath);
      }
    });
    return removed;
  }

  /** Replace one file batch transactionally. */
  public storeFileBatch(
    filePath: string,
    nodes: GraphNodeRecord[],
    edges: GraphEdgeRecord[],
  ): void {
    this.database.transaction(() => {
      this.removeFileData(filePath);
      for (const node of nodes) {
        this.upsertNode(node);
      }
      for (const edge of edges) {
        this.upsertEdge(edge);
      }
    });
  }

  /** Return nodes stored for given file. */
  public getNodesByFile(filePath: string): GraphNodeRecord[] {
    return (this.selectNodesByFileStatement.all([filePath]) as unknown as GraphNodeRecord[]).map(
      (row) => ({
        ...row,
        isTest: Boolean(row.isTest),
      }),
    );
  }

  /** Return edges where source matches qualified name. */
  public getEdgesBySource(sourceQualified: string): GraphEdgeRecord[] {
    return this.selectEdgesBySourceStatement.all([sourceQualified]) as unknown as GraphEdgeRecord[];
  }

  /** Return edges where target matches qualified name. */
  public getEdgesByTarget(targetQualified: string): GraphEdgeRecord[] {
    return this.selectEdgesByTargetStatement.all([targetQualified]) as unknown as GraphEdgeRecord[];
  }

  /** Return one node by qualified name. */
  public getNodeByQualifiedName(qualifiedName: string): GraphNodeRecord | undefined {
    const row = this.selectNodeByQualifiedNameStatement.get([qualifiedName]) as
      | GraphNodeRecord
      | undefined;
    return row ? { ...row, isTest: Boolean(row.isTest) } : undefined;
  }

  /** Return latest file hash metadata when file already exists in graph. */
  public getFileRecord(filePath: string): GraphFileRecord | undefined {
    const row = this.selectFileRecordStatement.get<{
      fileHash: string | null;
      updatedAt: number | null;
    }>([filePath]);
    if (!row || row.fileHash === null) {
      return undefined;
    }

    return {
      fileHash: row.fileHash,
      updatedAt: row.updatedAt === null ? null : Number(row.updatedAt),
    };
  }

  /** Return files importing given target file through IMPORTS_FROM edges. */
  public getDependentFiles(targetFilePath: string): string[] {
    return this.selectDependentsStatement
      .all<{ filePath: string }>([targetFilePath])
      .map((row) => row.filePath);
  }

  /** Clear derived package boundary nodes and edges before recomputing monorepo graph. */
  public clearPackageBoundaryData(): void {
    this.database.transaction(() => {
      this.deletePackageBoundaryEdgesStatement.run();
      this.deletePackageBoundaryNodesStatement.run();
    });
  }

  /** Return edges of one kind for bounded graph-derived aggregations. */
  public getEdgesByKind(kind: string): GraphEdgeRecord[] {
    return this.selectEdgesByKindStatement.all([kind]) as unknown as GraphEdgeRecord[];
  }

  /** Search nodes by symbol name, qualified name, file path, params, or return type. */
  public searchNodes(query: string, limit: number): GraphNodeRecord[] {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    if (this.searchNodesFtsStatement && this.getMetadata("fts5_available") === "true") {
      try {
        const ftsQuery = toFtsQuery(query);
        if (ftsQuery) {
          const rows = this.searchNodesFtsStatement.all([
            ftsQuery,
            safeLimit,
          ]) as unknown as GraphNodeRecord[];
          return rows.map((row) => ({ ...row, isTest: Boolean(row.isTest) }));
        }
      } catch {
        // Fall through to LIKE search when FTS syntax or runtime support fails.
      }
    }

    const contains = `%${query}%`;
    const prefix = `${query}%`;
    return (
      this.searchNodesStatement.all([
        contains,
        contains,
        contains,
        query,
        prefix,
        safeLimit,
      ]) as unknown as GraphNodeRecord[]
    ).map((row) => ({ ...row, isTest: Boolean(row.isTest) }));
  }

  /** Rebuild FTS index from current nodes table after mismatch or repair request. */
  public rebuildSearchIndex(): void {
    if (!this.rebuildFtsStatement || this.getMetadata("fts5_available") !== "true") return;
    this.rebuildFtsStatement.run();
  }

  /** Persist small metadata key-value pair. */
  public setMetadata(key: string, value: string): void {
    this.upsertMetadataStatement.run([key, value]);
  }

  /** Read metadata value by key. */
  public getMetadata(key: string): string | undefined {
    return this.selectMetadataStatement.get<{ value: string }>([key])?.value;
  }

  /** Return aggregate graph stats for status and health checks. */
  public getStats(): GraphStats {
    const row = (this.statsStatement.get() as
      | { nodeCount: number; edgeCount: number; lastUpdatedAt: number | null }
      | undefined) ?? {
      nodeCount: 0,
      edgeCount: 0,
      lastUpdatedAt: null,
    };

    return {
      nodeCount: Number(row.nodeCount ?? 0),
      edgeCount: Number(row.edgeCount ?? 0),
      lastUpdatedAt: row.lastUpdatedAt === null ? null : Number(row.lastUpdatedAt),
    };
  }
}

function toFtsQuery(query: string): string | undefined {
  const terms = query
    .split(/[^\p{L}\p{N}_./:-]+/u)
    .map((term) => term.trim())
    .filter(Boolean)
    .slice(0, 8);
  if (terms.length === 0) return undefined;
  return terms.map((term) => `"${term.replaceAll('"', '""')}"*`).join(" AND ");
}
