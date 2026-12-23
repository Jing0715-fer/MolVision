// 只读生物信息数据库代理（RCSB PDB / UniProt）：
// 为 ReAct Agent 提供结构元数据（分辨率/实验方法/配体/UniProt 映射）与功能位点注释
// （活性位点/结合位点/跨膜区/已知突变位点），严格校验 ID 格式并压缩输出体积。
import { NextResponse } from 'next/server'

const PDB_ID_RE = /^[0-9A-Za-z]{4}$/
const UNIPROT_ID_RE = /^[A-Za-z0-9_-]{4,16}$/
const FETCH_TIMEOUT_MS = 12_000

const PRIORITY_FEATURE_TYPES = new Set([
  'Active site',
  'Binding site',
  'Metal binding',
  'Site',
  'Transmembrane',
  'Intramembrane',
  'Topological domain',
  'Domain',
  'Disulfide bond',
  'Natural variant',
  'Mutagenesis',
])

const bioJsonCache = new Map<string, { ts: number; data: unknown }>()
const BIO_CACHE_TTL_MS = 10 * 60_000
const BIO_CACHE_MAX = 48

function getBioCache(key: string): unknown | undefined {
  const hit = bioJsonCache.get(key)
  if (!hit) return undefined
  if (Date.now() - hit.ts > BIO_CACHE_TTL_MS) {
    bioJsonCache.delete(key)
    return undefined
  }
  return hit.data
}

function setBioCache(key: string, data: unknown) {
  if (bioJsonCache.has(key)) bioJsonCache.delete(key)
  bioJsonCache.set(key, { ts: Date.now(), data })
  while (bioJsonCache.size > BIO_CACHE_MAX) {
    const first = bioJsonCache.keys().next().value
    if (first !== undefined) bioJsonCache.delete(first)
    else break
  }
}

async function fetchJson(url: string, init?: RequestInit): Promise<{ ok: boolean; status: number; data: unknown }> {
  const cacheKey = `${init?.method ?? 'GET'}:${url}:${typeof init?.body === 'string' ? init.body : ''}`
  const cached = getBioCache(cacheKey)
  if (cached !== undefined) return { ok: true, status: 200, data: cached }

  // 每次尝试独立超时（避免首次挂满 12s 导致第二次重试无剩余时间），对网络异常与 429/502/503/504 重试一次
  let lastErr: unknown
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: {
          Accept: 'application/json',
          'User-Agent': 'MolVision/1.0 (molecular viewer)',
          ...(init?.headers ?? {}),
        },
      })
      if (!res.ok) {
        if ((res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) && attempt === 0) {
          await new Promise(r => setTimeout(r, 500))
          continue
        }
        return { ok: false, status: res.status, data: null }
      }
      const data = await res.json()
      setBioCache(cacheKey, data)
      return { ok: true, status: res.status, data }
    } catch (e) {
      lastErr = e
      if (attempt === 0) await new Promise(r => setTimeout(r, 450))
    }
  }
  throw lastErr
}

async function handlePdb(rawId: string) {
  const id = rawId.trim().toUpperCase()
  if (!PDB_ID_RE.test(id)) {
    return NextResponse.json({ error: `Invalid PDB ID "${rawId}". Expected 4 alphanumeric characters (e.g. 4HHB).` }, { status: 400 })
  }

  const gqlQuery = `
    query EntrySummary($id: String!) {
      entry(entry_id: $id) {
        rcsb_id
        struct { title }
        exptl { method }
        rcsb_entry_info {
          resolution_combined
          molecular_weight
          deposited_atom_count
          polymer_entity_count
          nonpolymer_entity_count
        }
        rcsb_accession_info {
          initial_release_date
          revision_date
        }
        rcsb_primary_citation {
          title
          rcsb_journal_abbrev
          year
          pdbx_database_id_PubMed
          pdbx_database_id_DOI
        }
        polymer_entities {
          rcsb_polymer_entity { pdbx_description }
          entity_poly {
            pdbx_strand_id
            rcsb_sample_sequence_length
            type
          }
          rcsb_entity_source_organism { ncbi_scientific_name }
          rcsb_polymer_entity_container_identifiers {
            uniprot_ids
          }
        }
        nonpolymer_entities {
          nonpolymer_comp {
            chem_comp { id name formula }
          }
          rcsb_nonpolymer_entity_container_identifiers {
            auth_asym_ids
          }
        }
      }
    }
  `

  try {
    const gql = await fetchJson('https://data.rcsb.org/graphql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: gqlQuery, variables: { id } }),
    })

    const entry = (gql.data as { data?: { entry?: Record<string, unknown> | null } } | null)?.data?.entry
    if (gql.ok && entry) {
      const info = entry.rcsb_entry_info as {
        resolution_combined?: number[]
        molecular_weight?: number
        deposited_atom_count?: number
        polymer_entity_count?: number
        nonpolymer_entity_count?: number
      } | undefined
      const exptl = entry.exptl as Array<{ method?: string }> | undefined
      const acc = entry.rcsb_accession_info as { initial_release_date?: string; revision_date?: string } | undefined
      const cite = entry.rcsb_primary_citation as {
        title?: string
        rcsb_journal_abbrev?: string
        year?: number
        pdbx_database_id_PubMed?: number
        pdbx_database_id_DOI?: string
      } | undefined
      const polys = (entry.polymer_entities as Array<{
        rcsb_polymer_entity?: { pdbx_description?: string }
        entity_poly?: { pdbx_strand_id?: string; rcsb_sample_sequence_length?: number; type?: string }
        rcsb_entity_source_organism?: Array<{ ncbi_scientific_name?: string }>
        rcsb_polymer_entity_container_identifiers?: { uniprot_ids?: string[] }
      }> | undefined) ?? []
      const nonpolys = (entry.nonpolymer_entities as Array<{
        nonpolymer_comp?: { chem_comp?: { id?: string; name?: string; formula?: string } }
        rcsb_nonpolymer_entity_container_identifiers?: { auth_asym_ids?: string[] }
      }> | undefined) ?? []

      return NextResponse.json({
        pdbId: entry.rcsb_id ?? id,
        title: (entry.struct as { title?: string } | undefined)?.title ?? '',
        methods: (exptl ?? []).map(e => e.method).filter(Boolean),
        resolutionAngstrom: info?.resolution_combined?.[0] ?? null,
        molecularWeightKDa: info?.molecular_weight ?? null,
        depositedAtoms: info?.deposited_atom_count ?? null,
        releaseDate: acc?.initial_release_date?.slice(0, 10) ?? null,
        citation: cite ? {
          title: cite.title ?? '',
          journal: cite.rcsb_journal_abbrev ?? '',
          year: cite.year ?? null,
          pmid: cite.pdbx_database_id_PubMed ?? null,
          doi: cite.pdbx_database_id_DOI ?? null,
        } : null,
        polymers: polys.slice(0, 12).map(p => ({
          description: p.rcsb_polymer_entity?.pdbx_description ?? '',
          chains: p.entity_poly?.pdbx_strand_id ?? '',
          length: p.entity_poly?.rcsb_sample_sequence_length ?? null,
          type: p.entity_poly?.type ?? '',
          organism: p.rcsb_entity_source_organism?.[0]?.ncbi_scientific_name ?? '',
          uniprotIds: p.rcsb_polymer_entity_container_identifiers?.uniprot_ids ?? [],
        })),
        ligands: nonpolys.slice(0, 16).map(np => ({
          id: np.nonpolymer_comp?.chem_comp?.id ?? '',
          name: np.nonpolymer_comp?.chem_comp?.name ?? '',
          formula: np.nonpolymer_comp?.chem_comp?.formula ?? '',
          chains: np.rcsb_nonpolymer_entity_container_identifiers?.auth_asym_ids ?? [],
        })),
      })
    }

    const rest = await fetchJson(`https://data.rcsb.org/rest/v1/core/entry/${id}`)
    if (!rest.ok || !rest.data) {
      return NextResponse.json(
        { error: rest.status === 404 ? `PDB entry "${id}" not found in RCSB.` : `RCSB lookup failed (HTTP ${rest.status}).` },
        { status: rest.status === 404 ? 404 : 502 },
      )
    }
    const r = rest.data as Record<string, unknown>
    return NextResponse.json({
      pdbId: id,
      title: (r.struct as { title?: string } | undefined)?.title ?? '',
      methods: ((r.exptl as Array<{ method?: string }> | undefined) ?? []).map(e => e.method).filter(Boolean),
      resolutionAngstrom: (r.rcsb_entry_info as { resolution_combined?: number[] } | undefined)?.resolution_combined?.[0] ?? null,
      releaseDate: (r.rcsb_accession_info as { initial_release_date?: string } | undefined)?.initial_release_date?.slice(0, 10) ?? null,
    })
  } catch (e) {
    const msg = e instanceof Error && e.name === 'AbortError' ? 'RCSB request timed out.' : (e instanceof Error ? e.message : 'RCSB fetch error')
    return NextResponse.json({ error: msg }, { status: 504 })
  }
}

async function handleUniprot(rawId: string, featureTypesParam: string | null) {
  const id = rawId.trim()
  if (!UNIPROT_ID_RE.test(id)) {
    return NextResponse.json({ error: `Invalid UniProt accession/ID "${rawId}".` }, { status: 400 })
  }

  const filterTypes = featureTypesParam
    ? new Set(featureTypesParam.split(',').map(s => s.trim().toLowerCase()).filter(Boolean))
    : null

  try {
    const res = await fetchJson(`https://rest.uniprot.org/uniprotkb/${encodeURIComponent(id)}.json`)
    if (!res.ok || !res.data) {
      return NextResponse.json(
        { error: res.status === 404 ? `UniProt entry "${id}" not found.` : `UniProt lookup failed (HTTP ${res.status}).` },
        { status: res.status === 404 ? 404 : 502 },
      )
    }
    const u = res.data as {
      primaryAccession?: string
      uniProtkbId?: string
      proteinDescription?: { recommendedName?: { fullName?: { value?: string } } }
      genes?: Array<{ geneName?: { value?: string } }>
      organism?: { scientificName?: string }
      sequence?: { length?: number }
      comments?: Array<{
        commentType?: string
        texts?: Array<{ value?: string }>
        subcellularLocations?: Array<{ location?: { value?: string } }>
      }>
      features?: Array<{
        type?: string
        description?: string
        location?: { start?: { value?: number }; end?: { value?: number } }
        ligand?: { name?: string }
        alternativeSequence?: { originalSequence?: string; alternativeSequences?: string[] }
      }>
      uniProtKBCrossReferences?: Array<{
        database?: string
        id?: string
        properties?: Array<{ key?: string; value?: string }>
      }>
    }

    const fnComment = u.comments?.find(c => c.commentType === 'FUNCTION')?.texts?.[0]?.value ?? ''
    const locations = (u.comments ?? [])
      .filter(c => c.commentType === 'SUBCELLULAR LOCATION')
      .flatMap(c => (c.subcellularLocations ?? []).map(l => l.location?.value).filter((v): v is string => !!v))

    const rawFeatures = (u.features ?? []).filter(f => {
      const t = f.type ?? ''
      if (filterTypes) return filterTypes.has(t.toLowerCase())
      return PRIORITY_FEATURE_TYPES.has(t)
    })

    const features = rawFeatures.slice(0, 45).map(f => {
      const start = f.location?.start?.value ?? null
      const end = f.location?.end?.value ?? null
      const alt = f.alternativeSequence
      const mutation = alt?.originalSequence && alt.alternativeSequences?.length
        ? `${alt.originalSequence}->${alt.alternativeSequences.join('/')}`
        : undefined
      return {
        type: f.type ?? '',
        start,
        end: end !== start ? end : undefined,
        description: (f.description || f.ligand?.name || '').slice(0, 140),
        ...(mutation ? { change: mutation } : {}),
      }
    })

    const pdbRefs = (u.uniProtKBCrossReferences ?? [])
      .filter(x => x.database === 'PDB' && x.id)
      .slice(0, 15)
      .map(x => {
        const props = Object.fromEntries((x.properties ?? []).map(p => [p.key ?? '', p.value ?? '']))
        return {
          pdbId: x.id!,
          method: props.Method || undefined,
          resolution: props.Resolution || undefined,
          chains: props.Chains || undefined,
        }
      })

    return NextResponse.json({
      accession: u.primaryAccession ?? id,
      entryName: u.uniProtkbId ?? '',
      proteinName: u.proteinDescription?.recommendedName?.fullName?.value ?? '',
      genes: (u.genes ?? []).map(g => g.geneName?.value).filter(Boolean),
      organism: u.organism?.scientificName ?? '',
      sequenceLength: u.sequence?.length ?? null,
      functionSummary: fnComment.slice(0, 500),
      subcellularLocation: [...new Set(locations)].slice(0, 8),
      totalMatchingFeatures: rawFeatures.length,
      features,
      pdbCrossRefs: pdbRefs,
    })
  } catch (e) {
    const msg = e instanceof Error && e.name === 'AbortError' ? 'UniProt request timed out.' : (e instanceof Error ? e.message : 'UniProt fetch error')
    return NextResponse.json({ error: msg }, { status: 504 })
  }
}

const ALPHAFOLD_API_BASE = 'https://alphafold.ebi.ac.uk/api/prediction'
const EMDB_API_BASE = 'https://www.ebi.ac.uk/emdb/api'

async function handleAlphaFold(rawId: string) {
  const id = rawId.trim().toUpperCase().replace(/^AF[-:]/, '')
  if (!UNIPROT_ID_RE.test(id)) {
    return NextResponse.json({ error: `Invalid UniProt accession "${rawId}" for AlphaFold DB.` }, { status: 400 })
  }
  try {
    const res = await fetchJson(`${ALPHAFOLD_API_BASE}/${encodeURIComponent(id)}`)
    if (!res.ok || !Array.isArray(res.data) || res.data.length === 0) {
      return NextResponse.json(
        { error: res.status === 404 ? `AlphaFold prediction for "${id}" not found.` : `AlphaFold DB lookup failed (HTTP ${res.status}).` },
        { status: res.status === 404 ? 404 : 502 },
      )
    }
    const entry = res.data[0] as Record<string, unknown>
    const seqLen = typeof entry.uniprotEnd === 'number' && typeof entry.uniprotStart === 'number'
      ? entry.uniprotEnd - entry.uniprotStart + 1
      : (typeof entry.uniprotSequence === 'string' ? entry.uniprotSequence.length : null)
    return NextResponse.json({
      entryId: entry.entryId ?? `AF-${id}-F1`,
      loadCommand: `load AF-${id}`,
      uniprotAccession: entry.uniprotAccession ?? id,
      gene: entry.gene ?? '',
      proteinName: entry.uniprotDescription ?? '',
      organism: entry.organismScientificName ?? '',
      sequenceLength: seqLen,
      latestVersion: entry.latestVersion ?? null,
      globalMetricPlddt: entry.globalMetricValue ?? null,
      fractionPlddtVeryHigh: entry.fractionPlddtVeryHigh ?? null,
      fractionPlddtConfident: entry.fractionPlddtConfident ?? null,
      fractionPlddtLow: entry.fractionPlddtLow ?? null,
      fractionPlddtVeryLow: entry.fractionPlddtVeryLow ?? null,
      pdbUrl: entry.pdbUrl ?? null,
      cifUrl: entry.cifUrl ?? null,
      paeImageUrl: entry.paeImageUrl ?? null,
      note: 'B-factor column in AlphaFold models stores per-residue pLDDT confidence (0-100). Use "color bfactor" after loading to visualize confidence.',
    })
  } catch (e) {
    const msg = e instanceof Error && e.name === 'AbortError' ? 'AlphaFold DB request timed out.' : (e instanceof Error ? e.message : 'AlphaFold DB fetch error')
    return NextResponse.json({ error: msg }, { status: 504 })
  }
}

async function handleEmdb(rawId: string) {
  const m = rawId.trim().toUpperCase().match(/^(?:EMD-?)?(\d{3,6})$/)
  if (!m) {
    return NextResponse.json({ error: `Invalid EMDB ID "${rawId}". Expected format like "EMD-30210" or "30210".` }, { status: 400 })
  }
  const emdbId = `EMD-${m[1]}`
  try {
    const res = await fetchJson(`${EMDB_API_BASE}/entry/${emdbId}`)
    if (!res.ok || !res.data) {
      return NextResponse.json(
        { error: res.status === 404 ? `EMDB entry "${emdbId}" not found.` : `EMDB lookup failed (HTTP ${res.status}).` },
        { status: res.status === 404 ? 404 : 502 },
      )
    }
    const d = res.data as Record<string, unknown>
    const admin = d.admin as { title?: string; key_dates?: { map_release?: string } } | undefined
    const structDet = d.structure_determination_list as {
      structure_determination?: Array<{
        method?: string
        image_processing?: Array<{
          final_reconstruction?: {
            resolution?: { valueOf_?: number } | number
            resolution_method?: string
            number_images_used?: number
          }
        }>
        microscopy_list?: { microscopy?: Array<{ microscope?: string }> }
      }>
    } | undefined
    const mapInfo = d.map as {
      contour_list?: { contour?: Array<{ level?: number; primary?: boolean }> }
      pixel_spacing?: { x?: { valueOf_?: number } }
      dimensions?: { col?: number; row?: number; sec?: number }
      symmetry?: { point_group?: string }
    } | undefined
    const crossrefs = d.crossreferences as { pdb_list?: { pdb_reference?: Array<{ pdb_id?: string }> } } | undefined

    const det0 = structDet?.structure_determination?.[0]
    const recon = det0?.image_processing?.[0]?.final_reconstruction
    const resRaw = recon?.resolution
    const resolutionAngstrom = typeof resRaw === 'number'
      ? resRaw
      : (typeof resRaw === 'object' && resRaw && typeof resRaw.valueOf_ === 'number' ? resRaw.valueOf_ : null)
    const primaryContour = mapInfo?.contour_list?.contour?.find(c => c.primary)?.level
      ?? mapInfo?.contour_list?.contour?.[0]?.level
      ?? null
    const fittedPdbs = (crossrefs?.pdb_list?.pdb_reference ?? [])
      .map(p => p.pdb_id?.toUpperCase())
      .filter((x): x is string => !!x)
      .slice(0, 12)

    return NextResponse.json({
      emdbId,
      title: admin?.title ?? '',
      releaseDate: admin?.key_dates?.map_release?.slice(0, 10) ?? null,
      method: det0?.method ?? '',
      resolutionAngstrom,
      resolutionMethod: recon?.resolution_method ?? null,
      particlesUsed: recon?.number_images_used ?? null,
      microscope: det0?.microscopy_list?.microscopy?.[0]?.microscope ?? null,
      recommendedContourLevel: primaryContour,
      voxelSpacingAngstrom: mapInfo?.pixel_spacing?.x?.valueOf_ ?? null,
      mapDimensions: mapInfo?.dimensions ? [mapInfo.dimensions.col, mapInfo.dimensions.row, mapInfo.dimensions.sec] : null,
      symmetry: mapInfo?.symmetry?.point_group ?? null,
      fittedPdbIds: fittedPdbs,
    })
  } catch (e) {
    const msg = e instanceof Error && e.name === 'AbortError' ? 'EMDB request timed out.' : (e instanceof Error ? e.message : 'EMDB fetch error')
    return NextResponse.json({ error: msg }, { status: 504 })
  }
}

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url)
  const source = (searchParams.get('source') ?? '').trim().toLowerCase()
  const id = (searchParams.get('id') ?? '').trim()
  if (!id) {
    return NextResponse.json({ error: 'Missing required query parameter "id".' }, { status: 400 })
  }
  if (source === 'pdb') return handlePdb(id)
  if (source === 'uniprot') return handleUniprot(id, searchParams.get('featureTypes'))
  if (source === 'alphafold') return handleAlphaFold(id)
  if (source === 'emdb') return handleEmdb(id)
  return NextResponse.json({ error: 'Invalid "source". Supported values: "pdb", "uniprot", "alphafold", "emdb".' }, { status: 400 })
}
