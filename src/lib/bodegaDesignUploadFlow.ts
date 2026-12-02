import type { AppRole } from './roles'
import { supervisorSetProjectStatus } from './bodegaProjectStatus'
import {
  BODEGA_PROYECTOS_BUCKET,
  fetchNextDesignVersionNumber,
  insertDesignVersion,
  supersedeOlderPendingDesignVersions,
  type DesignPackageCategory,
  type ProjectDesignVersionRow,
} from './designVersionsRepo'
import { insertProjectActivity } from './projectActivityRepo'
import { analyzeDesignZip, type ZipDesignAnalysis } from './zipDesignPackage'
import { sanitizeStorageFileName } from './bodegaOrdenes'
import {
  assertBodegaProyectosStorageZipAllowed,
  uploadBodegaProyectosBinary,
} from './bodegaStorageUpload'
import { getSupabase } from './supabaseClient'
import { isXtDesignFile, parseXtFile } from './xtParasolidPieces'
import { notifyProgrammersDesignXtUploaded } from './notifyBodegaDesignXt'
import {
  fetchLatestProjectProveedor,
  isExternalBodegaProveedor,
  tryFinalizeExternalProviderProject,
} from './bodegaExternalProvider'

/** Campos mínimos del proyecto para registrar una versión de diseño. */
export type BodegaDesignUploadProject = {
  id: string
  folio: string
  status: string
}

/**
 * Sube un ZIP de diseño (nueva versión), registra actividad y opcionalmente mueve el estado a «revisión diseño»
 * solo en fases tempranas de diseño (misma regla que en Bodega).
 */
export async function runDesignZipUpload(args: {
  project: BodegaDesignUploadProject
  file: File
  comment: string | null
  existingDesignVersions: Pick<ProjectDesignVersionRow, 'status' | 'version' | 'package_category'>[]
  uploaderRole: AppRole
  onPhase?: (phase: string) => void
  /** p. ej. `bodega_entregas` | `archivos_supervisor` (historial / depuración). */
  uploadOrigin?: string
  /** Referencia del supervisor (no es entrega formal ni pasa por revisión de diseño). */
  packageCategory?: DesignPackageCategory
  /** Evita re-analizar el ZIP en subidas masivas por OC. */
  precomputedAnalysis?: ZipDesignAnalysis
  /**
   * `false` deja vivas las entregas anteriores en revisión: la nueva se suma en vez de corregirlas.
   * Se usa cuando la diseñadora entrega el ensamble partido en varios .x_t.
   */
  supersedePending?: boolean
  /**
   * Piezas del `.x_t` que sí se entregan. Las que la diseñadora quitó en la revisión previa
   * no se registran ni llegan al encargado. Sin esta lista se entrega el ensamble completo.
   */
  keepPieceNames?: string[]
}): Promise<boolean> {
  const { project, file, comment, existingDesignVersions, uploaderRole, onPhase, uploadOrigin, packageCategory } = args
  const cat: DesignPackageCategory = packageCategory ?? 'entrega_diseno'
  const phase = (p: string) => {
    onPhase?.(p)
  }

  assertBodegaProyectosStorageZipAllowed(file)

  const asXt = isXtDesignFile(file)
  let analysis: ZipDesignAnalysis
  let keptPieces: string[] = []
  let removedPieceCount = 0
  if (asXt) {
    phase('Leyendo ensamble .x_t…')
    const parsed = await parseXtFile(file)
    if (parsed.format !== 'text') {
      throw new Error(
        `El archivo es FORMAT=${parsed.format}. Solo se puede entregar Parasolid en texto (.x_t), no .x_b binario.`,
      )
    }
    if (parsed.pieces.length === 0) {
      throw new Error('No se detectaron piezas en el .x_t. Revisa que el ensamble sea FORMAT=text.')
    }
    if (args.keepPieceNames) {
      const keep = new Set(args.keepPieceNames)
      keptPieces = parsed.pieces.filter((p) => keep.has(p.name)).map((p) => p.name)
      if (keptPieces.length === 0) {
        throw new Error(`No queda ninguna pieza por entregar en ${file.name}: quitaste todas.`)
      }
      removedPieceCount = parsed.pieces.length - keptPieces.length
    } else {
      keptPieces = parsed.pieces.map((p) => p.name)
    }
    analysis = {
      entryHtmlPath: null,
      manifest: {
        fileCount: 1,
        totalBytes: file.size,
        extensionCounts: { x_t: 1 },
        topLevelFolders: [],
        hasHtml: false,
        hasPdf: false,
        hasSolidworks: false,
        entryPaths: keptPieces,
        kind: 'xt',
        assemblyKey: parsed.assemblyKey,
        exportedBy: parsed.exportedBy,
        pieceNames: keptPieces,
      },
    }
  } else {
    phase('Analizando ZIP…')
    analysis = args.precomputedAnalysis ?? (await analyzeDesignZip(file))
  }

  phase('Preparando subida…')
  const nextV = await fetchNextDesignVersionNumber(project.id, cat)

  const sb = getSupabase()
  const ext = asXt ? (file.name.match(/\.x_t$/i) ? '.x_t' : '.xt') : '.zip'
  const safeName = sanitizeStorageFileName(file.name.replace(/\.(zip|x_t|xt)$/i, '') + ext)
  const folderSeg = cat === 'info_cliente' ? 'info_cliente' : 'diseno'
  const path = `${project.folio}/${folderSeg}/v${nextV}/${crypto.randomUUID()}-${safeName}`
  await uploadBodegaProyectosBinary(
    sb,
    BODEGA_PROYECTOS_BUCKET,
    path,
    file,
    asXt ? 'application/octet-stream' : 'application/zip',
  )

  phase('Guardando versión…')
  return registerDesignZipVersionForProject({
    project,
    analysis,
    storagePath: path,
    zipFilename: file.name,
    version: nextV,
    comment,
    packageCategory: cat,
    uploaderRole,
    uploadOrigin,
    existingDesignVersions,
    supersedePending: args.supersedePending,
    removedPieceCount,
  })
}

async function registerDesignZipVersionForProject(args: {
  project: BodegaDesignUploadProject
  analysis: ZipDesignAnalysis
  storagePath: string
  zipFilename: string
  version?: number
  comment: string | null
  packageCategory: DesignPackageCategory
  uploaderRole: AppRole
  uploadOrigin?: string
  existingDesignVersions: Pick<ProjectDesignVersionRow, 'status' | 'version' | 'package_category'>[]
  supersedePending?: boolean
  /** Piezas que la diseñadora quitó antes de entregar (queda en el historial del proyecto). */
  removedPieceCount?: number
}): Promise<boolean> {
  const { project, analysis, storagePath, zipFilename, comment, packageCategory: cat, uploaderRole, uploadOrigin, existingDesignVersions } =
    args
  const nextV = args.version ?? (await fetchNextDesignVersionNumber(project.id, cat))
  const rowStatus = cat === 'info_cliente' ? 'aprobada' : 'en_revision'
  await insertDesignVersion({
    projectId: project.id,
    version: nextV,
    packageCategory: cat,
    zipStoragePath: storagePath,
    zipFilename,
    status: rowStatus,
    entryHtmlPath: analysis.entryHtmlPath,
    manifest: analysis.manifest as unknown as Record<string, unknown>,
    comentarios: comment,
  })

  if (cat === 'entrega_diseno' && rowStatus === 'en_revision' && args.supersedePending !== false) {
    await supersedeOlderPendingDesignVersions(project.id, nextV)
  }

  const entregaRows = existingDesignVersions.filter(
    (x) => (x.package_category ?? 'entrega_diseno') === 'entrega_diseno',
  )
  const esCorreccion =
    cat === 'entrega_diseno' &&
    (project.status === 'modificacion_diseno' ||
      project.status === 'diseno_parcial' ||
      entregaRows.some((x) => x.status === 'requiere_cambios'))

  await insertProjectActivity({
    projectId: project.id,
    type: 'design_uploaded',
    payload: {
      version: nextV,
      zip: zipFilename,
      entry_html_path: analysis.entryHtmlPath,
      es_correccion: esCorreccion,
      uploader_role: uploaderRole,
      package_category: cat,
      comment: comment,
      ...(uploadOrigin ? { origen: uploadOrigin } : {}),
      ...(analysis.manifest.kind === 'xt'
        ? { kind: 'xt', piece_count: analysis.manifest.pieceNames?.length ?? analysis.manifest.entryPaths?.length ?? 0 }
        : {}),
      ...(args.removedPieceCount ? { piezas_quitadas: args.removedPieceCount } : {}),
    },
  })

  const st = project.status
  const finalizedRow = await getSupabase()
    .from('bodega_projects')
    .select('project_finalized_at')
    .eq('id', project.id)
    .maybeSingle()
  const yaFinalizado = Boolean(finalizedRow.data?.project_finalized_at)
  // Nueva entrega formal aunque el proyecto ya estuviera en diseno_aprobado / programación.
  const shouldMoveToRevisionDiseno =
    !yaFinalizado &&
    cat === 'entrega_diseno' &&
    st !== 'revision_diseno' &&
    st !== 'terminado' &&
    (st === 'pendiente' ||
      st === 'en_diseno' ||
      st === 'modificacion_diseno' ||
      st === 'diseno_parcial' ||
      st === 'diseno_aprobado' ||
      st === 'en_programacion' ||
      st === 'revision_programacion' ||
      st === 'en_perfilado' ||
      st === 'en_maquinado' ||
      st === 'en_detallado' ||
      st === 'en_armado')

  const externalProvider =
    cat === 'entrega_diseno' &&
    isExternalBodegaProveedor(await fetchLatestProjectProveedor(project.id))

  if (shouldMoveToRevisionDiseno && !externalProvider) {
    await supervisorSetProjectStatus({
      projectId: project.id,
      status: 'revision_diseno',
      comment: 'En revisión (entrega de diseño subida)',
    })
  }

  if (cat !== 'entrega_diseno') return false
  const externalFinalized = await tryFinalizeExternalProviderProject(project.id)
  if (analysis.manifest.kind === 'xt' && !externalFinalized && !yaFinalizado) {
    await notifyProgrammersDesignXtUploaded({
      projectId: project.id,
      filename: zipFilename,
      pieceCount: analysis.manifest.pieceNames?.length ?? analysis.manifest.entryPaths?.length ?? 0,
    })
  }
  return externalFinalized
}

export type OcDesignZipBulkUploadResult = {
  okFolios: string[]
  failed: { folio: string; error: string }[]
}

const OC_BULK_REGISTER_CONCURRENCY = 4

function ocSharedInfoClientePath(ocNumero: string, fileName: string): string {
  const oc = sanitizeStorageFileName(ocNumero.trim() || 'sin-oc')
  const safeName = sanitizeStorageFileName(fileName.replace(/\.zip$/i, '') + '.zip')
  return `${oc}/info_cliente/compartido/${crypto.randomUUID()}/${safeName}`
}

/** Mismo ZIP de referencia en todos los proyectos de una orden de compra (una subida a Storage). */
export async function runDesignZipUploadForOcProjects(args: {
  projects: BodegaDesignUploadProject[]
  ocNumero: string
  file: File
  comment: string | null
  uploaderRole: AppRole
  onPhase?: (phase: string) => void
  uploadOrigin?: string
  packageCategory?: DesignPackageCategory
  loadExistingVersions: (
    projectId: string,
  ) => Promise<Pick<ProjectDesignVersionRow, 'status' | 'version' | 'package_category'>[]>
}): Promise<OcDesignZipBulkUploadResult> {
  const list = args.projects.filter((p) => p.id && p.folio)
  if (list.length === 0) {
    throw new Error('No hay proyectos vinculados a esta orden de compra.')
  }
  const cat: DesignPackageCategory = args.packageCategory ?? 'info_cliente'
  assertBodegaProyectosStorageZipAllowed(args.file)
  args.onPhase?.('Analizando ZIP…')
  const analysis = await analyzeDesignZip(args.file)

  const sb = getSupabase()
  const sharedPath = ocSharedInfoClientePath(args.ocNumero, args.file.name)
  args.onPhase?.('Subiendo archivo (una sola vez)…')
  await uploadBodegaProyectosBinary(sb, BODEGA_PROYECTOS_BUCKET, sharedPath, args.file, 'application/zip')

  const okFolios: string[] = []
  const failed: { folio: string; error: string }[] = []
  const total = list.length

  for (let i = 0; i < list.length; i += OC_BULK_REGISTER_CONCURRENCY) {
    const chunk = list.slice(i, i + OC_BULK_REGISTER_CONCURRENCY)
    const from = i + 1
    const to = Math.min(i + chunk.length, total)
    args.onPhase?.(`Vinculando proyectos ${from}–${to} de ${total}…`)
    const settled = await Promise.allSettled(
      chunk.map(async (project) => {
        const existingDesignVersions = await args.loadExistingVersions(project.id)
        await registerDesignZipVersionForProject({
          project,
          analysis,
          storagePath: sharedPath,
          zipFilename: args.file.name,
          comment: args.comment,
          packageCategory: cat,
          uploaderRole: args.uploaderRole,
          uploadOrigin: args.uploadOrigin,
          existingDesignVersions,
        })
        return project.folio
      }),
    )
    for (let j = 0; j < settled.length; j++) {
      const project = chunk[j]!
      const r = settled[j]!
      if (r.status === 'fulfilled') okFolios.push(r.value)
      else {
        failed.push({
          folio: project.folio,
          error: r.reason instanceof Error ? r.reason.message : 'Error al vincular',
        })
      }
    }
  }

  if (okFolios.length === 0) {
    throw new Error(failed[0]?.error ?? 'No se pudo vincular a ningún proyecto.')
  }

  return { okFolios, failed }
}
