import { createHash } from 'node:crypto'

// Build-time only. The release pipeline pins both the template-map digest and
// the reviewed allowlist. Unsupported syntax invalidates the entire page.
export function selectTemplate(bytes, manifest, page, allowed) {
  if (manifest.coverage !== 'static-only' ||
      createHash('sha256').update(bytes).digest('hex') !== manifest.mapSha256) throw Error('Template mismatch')
  const map = JSON.parse(bytes)
  if (map.hash !== manifest.templateHash || !Object.hasOwn(map.pages,page)) throw Error('Unknown page')
  const nodes = []
  function visit(list,parentId) {
    if (!Array.isArray(list)) throw Error('Unsupported template')
    for (const element of list) {
      const flag = element.condition?.raw
      if (element.type !== 'element' || element.tag !== 'view' ||
          Object.keys(element).some(k => !['tag','type','condition','children'].includes(k)) ||
          !allowed.includes(flag) || typeof flag !== 'string' || !/^[A-Za-z_][A-Za-z_0-9]{0,63}$/.test(flag) ||
          ['__proto__','constructor','prototype'].includes(flag) || nodes.length >= 32) throw Error('Unsupported template')
      const id = nodes.length
      nodes.push({id,flag,...(parentId === undefined ? {} : {parentId})})
      if (element.children) visit(element.children,id)
    }
  }
  visit(map.pages[page].template)
  if (!nodes.length || map.pages[page].conditionRenders?.length !== nodes.length ||
      map.pages[page].conditionRenders.some((rule,i)=>rule.type !== 'if' || rule.condition !== nodes[i].flag))
    throw Error('Unsupported template')
  return {templateHash:map.hash, coverage:manifest.coverage, nodes}
}
