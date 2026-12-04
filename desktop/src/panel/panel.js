(() => {
  const $ = id => document.getElementById(id)
  const request = (name, input) => window.packdeckRequest(name, input)
  const state = { data: null, tab: 'profiles', target: '', expanded: '', packs: new Set(), search: '', filter: 'all', add: false, create: false, source: '', folders: '', name: '', error: '', notice: '', busy: false, confirmPack: '', confirmRestore: false, fingerprints: null, reader: null, files: [], file: '', text: '', mode: 'rendered' }
  function el(tag, attrs, ...children) {
    const node = document.createElement(tag)
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value == null || value === false) continue
      if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value)
      else if (key === 'class') node.className = value
      else if (key === 'disabled') node.disabled = true
      else if (key === 'value') node.value = value
      else node.setAttribute(key, String(value))
    }
    for (const child of children.flat()) if (child != null && child !== false) node.append(child instanceof Node ? child : document.createTextNode(String(child)))
    return node
  }
  const div = (cls, ...children) => el('div', { class: cls }, ...children)
  const button = (text, fn, attrs = {}) => el('button', { type: 'button', ...attrs, disabled: state.busy || attrs.disabled, onClick: fn }, text)
  const label = (text, cls = 'sub') => el('span', { class: cls }, text)
  const count = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`
  const input = (placeholder, key, type = 'text') => el('input', { id: `input-${key}`, type, placeholder, 'aria-label': placeholder, value: state[key], onInput: e => { state[key] = e.target.value; if (key === 'search') render() } })
  const switcher = (checked, name, fn, disabled = false) => button('', fn, { class: 'switch', role: 'switch', 'aria-label': name, 'aria-checked': String(checked), disabled })
  function report(result) {
    const value = result?.report ?? result
    return [...(value?.effects ?? []), ...(value?.commands ?? []).filter(item => item.code !== 0).map(item => `${item.command}: ${item.stderr || item.stdout}`)].join('\n')
  }
  async function run(action) {
    if (state.busy) return
    state.busy = true; state.error = ''; state.notice = ''; render()
    try { state.notice = report(await action()); state.data = await request('packdeck.snapshot') }
    catch (error) { state.error = error?.message || String(error) }
    finally { state.busy = false; render() }
  }
  const profiles = () => state.data?.profiles || []
  const packs = () => state.data?.packs || []
  const packFor = id => packs().find(p => p.id === id)
  const profileFor = name => profiles().find(p => p.name === name)
  const current = () => profileFor(state.target)
  const memberSkills = p => p.members.flatMap(m => (packFor(m.packId)?.skills || []).filter(s => !m.skillName || m.skillName === s.name))
  const enabled = (pack, name) => state.data?.switches.find(s => s.packId === pack && s.name === name)?.enabled !== false
  const grokOnly = pack => pack.id === 'installed:grok'
  const inProfile = (p, pack, skill) => p?.members.some(m => m.packId === pack && (!m.skillName || m.skillName === skill))
  function addMember(pack, skill) {
    if (!current()) { state.error = 'Create a profile first to add skills.'; render(); return }
    void run(() => request('packdeck.profile.add', { name: state.target, pack, ...(skill ? { skill } : {}) }))
  }
  function toggleSkill(pack, name) { void run(() => request('packdeck.skill.switch', { name, pack, enabled: !enabled(pack, name) })) }
  async function readFile(file) {
    state.file = file; state.text = null
    await run(async () => { const result = await request('packdeck.read', { pack: state.reader.pack, skill: state.reader.skill, file }); state.text = result.text ?? '' })
  }
  async function openReader(pack, skill) {
    state.reader = { pack, skill, from: state.tab }; state.files = []; state.file = ''; state.text = null
    await run(async () => { const result = await request('packdeck.read', { pack, skill }); state.files = result.files; if (state.files.length) { state.file = state.files.includes('SKILL.md') ? 'SKILL.md' : state.files[0]; const content = await request('packdeck.read', { pack, skill, file: state.file }); state.text = content.text ?? '' } })
  }
  const section = (title, action) => div('section-title', el('h2', null, title), action)
  const card = (head, body) => div('card', div('card-head', ...head), body ? div('card-body', ...body) : null)
  function addForm() {
    if (!state.add) return null
    return card([el('strong', null, 'Add pack to library'), button('×', () => { state.add = false; render() }, { 'aria-label': 'Close add pack form' })], [input('GitHub link or local folder', 'source'), input('Optional skill folders (comma separated)', 'folders'), button('Add pack', () => void run(async () => { const source = state.source.trim(); if (!source) throw new Error('Enter a GitHub link or folder.'); const result = await request('packdeck.add', { source, folders: state.folders.split(',').map(s => s.trim()).filter(Boolean) }); state.packs.add(result.id); state.source = ''; state.folders = ''; state.add = false; state.tab = 'library' }), { class: 'primary' })])
  }
  function profileView() {
    const out = [section(`Profiles (${profiles().length})`, button(state.create ? 'Close' : '+ New profile', () => { state.create = !state.create; render() }, { 'data-focus-key': 'new-profile' }))]
    if (state.create) out.push(card([input('New profile name', 'name'), button('Create', () => void run(async () => { const name = state.name.trim(); if (!name) throw new Error('Enter a profile name.'); await request('packdeck.profile.create', { name }); state.name = ''; state.create = false; state.target = state.expanded = name }), { class: 'primary' })]))
    if (!profiles().length) out.push(div('empty', el('strong', null, 'No profiles yet'), el('p', { class: 'sub' }, 'Create a profile to stack whole packs or single skills.'), button('Create first profile', () => { state.create = true; render() }, { class: 'primary' })))
    for (const p of profiles()) {
      const open = state.expanded === p.name
      const head = [button(`${open ? '⌄' : '›'} ${p.name}`, () => { state.expanded = open ? '' : p.name; state.target = p.name; render() }, { class: 'link grow', 'aria-expanded': String(open), 'data-focus-key': `profile:${p.name}` }), label(p.on ? 'On' : 'Off', `badge${p.on ? ' on' : ''}`), switcher(p.on, `Toggle ${p.name}`, () => void run(() => request('packdeck.profile.switch', { name: p.name, enabled: !p.on })))]
      const body = []
      if (open) {
        body.push(label(`${count(memberSkills(p).length, 'skill')} · ${count(p.members.filter(m => !m.skillName).length, 'whole pack')}`))
        if (!p.members.length) body.push(label('No packs or skills added yet.'))
        for (const m of p.members) {
          const skills = (packFor(m.packId)?.skills || []).filter(s => !m.skillName || s.name === m.skillName)
          body.push(div('item', div('grow', el('strong', null, m.skillName || m.packId), label(m.skillName ? ` · ${m.packId}` : ' · Whole pack'), div('chips', ...skills.map(s => button(s.name, () => void openReader(s.packId, s.name), { class: 'link', 'data-focus-key': `profile-reader:${p.name}:${s.packId}:${s.name}` })))), button('×', () => void run(() => request('packdeck.profile.remove', { name: p.name, pack: m.packId, ...(m.skillName ? { skill: m.skillName } : {}) })), { 'aria-label': `Remove ${m.skillName || m.packId} from ${p.name}`, 'data-focus-key': `member-remove:${p.name}:${m.packId}:${m.skillName || ''}` })))
        }
        body.push(button(`+ Add to ${p.name}`, () => { state.target = p.name; state.tab = 'library'; render() }))
      }
      out.push(card(head, open ? body : null))
    }
    return out
  }
  function libraryView() {
    const out = []
    if (profiles().length && !current()) state.target = profiles()[0].name
    if (profiles().length) out.push(div('target row', label('Adding to profile'), el('select', { 'aria-label': 'Target profile for quick add', onChange: e => { state.target = e.target.value; render() } }, profiles().map(p => el('option', { value: p.name, ...(p.name === state.target ? { selected: 'selected' } : {}) }, p.name)))))
    out.push(input('Search packs or skills', 'search', 'search'))
    out.push(div('chips', ...[['all', 'All'], ['github', 'GitHub'], ['installed', 'Installed'], ['overrides', 'Overrides']].map(([value, name]) => button(name, () => { state.filter = value; render() }, { 'aria-pressed': String(state.filter === value) }))))
    if (!packs().length) out.push(div('empty', el('strong', null, 'Your library is empty'), el('p', { class: 'sub' }, 'Import a repository, add a folder, or scan installed skills.'), button('Add pack', () => { state.add = true; render() })))
    const query = state.search.toLowerCase().trim(); let shown = 0
    for (const p of packs()) {
      const installed = p.id.startsWith('installed:'); const github = Boolean(p.commit)
      if (state.filter === 'installed' && !installed || state.filter === 'github' && !github) continue
      const matches = p.skills.filter(s => (state.filter !== 'overrides' || !enabled(p.id, s.name)) && (!query || `${p.id} ${p.author} ${s.name}`.toLowerCase().includes(query)))
      if (state.filter === 'overrides' && !matches.length || query && !`${p.id} ${p.author}`.toLowerCase().includes(query) && !matches.length) continue
      shown++
      const open = state.packs.has(p.id) || Boolean(query) || state.filter === 'overrides'
      const lock = profiles().find(profile => profile.members.some(m => m.packId === p.id))
      const switched = state.data?.switches.some(s => s.packId === p.id)
      const head = [button(`${open ? '⌄' : '›'} ${p.id}`, () => { if (state.packs.has(p.id)) state.packs.delete(p.id); else state.packs.add(p.id); render() }, { class: 'link grow', 'aria-expanded': String(open), 'data-focus-key': `pack:${p.id}` }), label(grokOnly(p) ? 'Grok · Read-only' : p.libraryOnly ? 'Library-only' : installed ? 'Installed' : p.commit ? `@${p.commit.slice(0, 7)}` : 'Local', 'badge'), current() && !p.libraryOnly && !grokOnly(p) ? button('+ Pack', () => addMember(p.id), { disabled: current().members.some(m => m.packId === p.id && !m.skillName), 'data-focus-key': `pack-add:${p.id}` }) : null]
      const body = [label(`${p.author} · ${count(p.skills.length, 'skill')}`)]
      if (p.libraryOnly) body.push(label('This pack is available in the library only.'))
      else for (const s of (query || state.filter === 'overrides' ? matches : p.skills)) {
        const inside = inProfile(current(), p.id, s.name), clash = !inside && current() && memberSkills(current()).some(x => x.name === s.name)
        body.push(div('item', button(s.name, () => void openReader(p.id, s.name), { class: 'link grow', 'data-focus-key': `library-reader:${p.id}:${s.name}` }), !enabled(p.id, s.name) ? label('Off', 'badge') : null, current() && !grokOnly(p) ? button(inside ? 'In profile' : clash ? 'Name taken' : '+ Add', () => addMember(p.id, s.name), { disabled: inside || clash, 'data-focus-key': `skill-add:${p.id}:${s.name}` }) : null, switcher(enabled(p.id, s.name), grokOnly(p) ? `${s.name} locked to protect Grok settings` : `Enable ${s.name}`, () => toggleSkill(p.id, s.name), grokOnly(p))))
      }
      if (state.confirmPack === p.id) body.push(div('callout danger', `Remove ${p.id} from the library? Existing source files are kept.`, div('chips', button('Confirm remove', () => void run(async () => { await request('packdeck.pack.remove', { pack: p.id }); state.confirmPack = '' })), button('Cancel', () => { state.confirmPack = ''; render() }))))
      else body.push(div('row', label(lock ? `In ${lock.name} — remove from profile first` : switched ? 'Has a skill switch — restore settings first' : p.source), button('Remove pack', () => { state.confirmPack = p.id; render() }, { disabled: Boolean(lock || switched), 'data-focus-key': `pack-remove:${p.id}` })))
      out.push(card(head, open ? body : null))
    }
    if (packs().length && !shown) out.push(div('empty', 'No packs or skills match this filter.'))
    return out
  }
  function markdown(text) {
    const container = div('reader')
    const lines = text.replace(/\r\n?/g, '\n').split('\n')
    if (lines[0] === '---') {
      const end = lines.indexOf('---', 1)
      if (end > 0) {
        const description = lines.slice(1, end).find(line => /^description:\s*/i.test(line))
        if (description) container.append(el('p', { class: 'sub' }, description.replace(/^description:\s*/i, '').replace(/^(['"])(.*)\1$/, '$2')))
        lines.splice(0, end + 1)
      }
    }
    function inline(parent, value) {
      const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\([^)]+\))/g
      let last = 0
      for (const match of value.matchAll(pattern)) {
        parent.append(document.createTextNode(value.slice(last, match.index)))
        const token = match[0]
        if (token.startsWith('`')) parent.append(el('code', null, token.slice(1, -1)))
        else if (token.startsWith('**')) parent.append(el('strong', null, token.slice(2, -2)))
        else if (token.startsWith('*')) parent.append(el('em', null, token.slice(1, -1)))
        else parent.append(document.createTextNode(`${token.slice(1, token.indexOf(']'))} (${token.slice(token.indexOf('(') + 1, -1)})`))
        last = match.index + token.length
      }
      parent.append(document.createTextNode(value.slice(last)))
    }
    let paragraph = [], list = null, pre = null
    const flush = () => { if (paragraph.length) { const p = el('p'); inline(p, paragraph.join(' ')); container.append(p); paragraph = [] } }
    for (const line of lines) {
      if (/^\s*```/.test(line)) { flush(); list = null; if (pre) pre = null; else { pre = el('pre'); container.append(pre) } continue }
      if (pre) { pre.append(document.createTextNode(`${line}\n`)); continue }
      if (!line.trim()) { flush(); list = null; continue }
      const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
      if (heading) { flush(); list = null; const h = el(`h${heading[1].length}`); inline(h, heading[2]); container.append(h); continue }
      const item = /^\s*(?:([-+*])\s+|(\d+)\.\s+)(.*)$/.exec(line)
      if (item) {
        flush(); const tag = item[2] ? 'ol' : 'ul'
        if (!list || list.tagName.toLowerCase() !== tag) { list = el(tag); container.append(list) }
        const li = el('li'); inline(li, item[3]); list.append(li); continue
      }
      list = null; paragraph.push(line.trim())
    }
    flush(); return container
  }
  function readerView() {
    const r = state.reader, p = packFor(r.pack), inside = inProfile(current(), r.pack, r.skill)
    const isMarkdown = /\.(?:md|markdown)$/i.test(state.file)
    return [div('row', button(`← ${r.from === 'profiles' ? 'Profiles' : 'Library'}`, () => { state.reader = null; render() }), div('row', label(grokOnly(p || {}) ? 'Grok read-only' : 'Skill switch'), switcher(enabled(r.pack, r.skill), `Toggle ${r.skill}`, () => toggleSkill(r.pack, r.skill), grokOnly(p || {})))), div('row', div('grow', el('strong', null, r.skill), div('sub', `${r.pack} · ${p?.author || 'Skill'}`)), current() && !grokOnly(p || {}) ? button(inside ? `In ${state.target}` : `+ Add to ${state.target}`, () => addMember(r.pack, r.skill), { disabled: inside }) : null), div('chips', ...state.files.map(file => button(file, () => void readFile(file), { 'aria-pressed': String(state.file === file) }))), div('row', button(isMarkdown ? (state.mode === 'raw' ? 'Rendered' : 'Raw') : 'Raw', () => { state.mode = state.mode === 'raw' ? 'rendered' : 'raw'; render() }, { disabled: !isMarkdown, 'data-focus-key': 'reader-mode' }), button('Copy', async () => { try { await navigator.clipboard.writeText(state.text); state.notice = 'Copied'; } catch (error) { state.error = error?.message || String(error) } render() }, { disabled: state.text == null })), state.file ? state.mode === 'raw' || !isMarkdown ? div('reader', el('pre', null, state.text)) : markdown(state.text ?? '') : label('No file selected.')]
  }
  function settingsView() {
    const setting = state.data?.singleSkillSwitch === 'on'
    return [card([div('grow', el('strong', null, 'Single-skill plugin takeover'), div('sub', 'Switch installed plugins off when a profile holds an individual skill.')), switcher(setting, 'Switch installed plugins for individual skills', () => void run(() => request('packdeck.setting', { enabled: !setting })))]), card([el('strong', null, 'Agent support and reload')], [['Claude Code', 'Full · /reload-plugins'], ['Codex', 'Full · New session'], ['Antigravity', 'Full · New chat'], ['Grok Build', 'Scan only · Settings protected']].map(([name, detail]) => div('row', name, label(detail)))), card([div('grow', el('strong', null, 'Skill fingerprints'), div('sub', 'Inspect hashes across agent skill roots.')), button(state.fingerprints ? 'Hide' : 'Inspect', () => { if (state.fingerprints) { state.fingerprints = null; render() } else void run(async () => { state.fingerprints = await request('packdeck.fingerprint') }) }, { 'data-focus-key': 'fingerprints' })], state.fingerprints ? [el('pre', { class: 'fingerprints' }, JSON.stringify(state.fingerprints, null, 2))] : null), card([div('grow', el('strong', null, 'Restore agent settings'), div('sub', 'Turns profiles off, releases skill switches, and restores settings. Keeps your library.'))], state.confirmRestore ? [label('Restore all Packdeck settings edits?'), div('chips', button('Confirm restore', () => void run(async () => { const result = await request('packdeck.restore'); state.confirmRestore = false; return result })), button('Cancel', () => { state.confirmRestore = false; render() }))] : [button('Restore settings', () => { state.confirmRestore = true; render() })])]
  }
  let pendingFocus = null
  function render() {
    const activeElement = document.activeElement
    const focused = activeElement?.dataset?.focusKey || activeElement?.id
    const start = activeElement?.selectionStart, end = activeElement?.selectionEnd
    if (focused && $('content').contains(activeElement)) pendingFocus = { key: focused, start, end }
    const active = profiles().filter(p => p.on).length
    $('active-count').textContent = active ? `${active} on` : 'All off'; $('profile-count').textContent = profiles().length; $('pack-count').textContent = packs().length
    $('tabs').hidden = Boolean(state.reader)
    document.querySelectorAll('[data-tab]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.tab === state.tab)))
    const messages = $('messages')
    const clashes = state.data?.clashes || []
    const messageKey = JSON.stringify([state.error, state.notice, clashes])
    if (messages.dataset.content !== messageKey) {
      messages.dataset.content = messageKey; messages.replaceChildren()
      if (state.error) messages.append(div('callout error', state.error, button('Dismiss', () => { state.error = ''; render() })))
      if (state.notice) messages.append(div('callout', state.notice, button('Dismiss', () => { state.notice = ''; render() })))
      if (clashes.length) messages.append(div('callout warning', `Skill ${clashes.length === 1 ? 'clash' : 'clashes'}: ${clashes.map(clash => clash.name).join(', ')}\nActive in ${[...new Set(clashes.flatMap(clash => clash.profiles))].join(', ')}.`, button('Inspect', () => { state.reader = null; state.tab = 'profiles'; state.expanded = clashes[0].profiles[0]; render() })))
    }
    $('content').replaceChildren(...[!state.reader && addForm(), state.reader ? readerView() : state.tab === 'profiles' ? profileView() : state.tab === 'library' ? libraryView() : settingsView()].flat().filter(Boolean))
    const occurrences = new Map()
    for (const node of $('content').querySelectorAll('button, input, select')) {
      if (node.id || node.dataset.focusKey) continue
      const name = `${node.tagName}:${node.getAttribute('aria-label') || node.textContent}`
      const count = occurrences.get(name) || 0; occurrences.set(name, count + 1)
      node.dataset.focusKey = `${name}:${count}`
    }
    if (pendingFocus) {
      const node = [...$('content').querySelectorAll('button, input, select')].find(item => item.id === pendingFocus.key || item.dataset.focusKey === pendingFocus.key)
      if (node && !node.disabled) {
        node.focus({ preventScroll: true }); if (typeof pendingFocus.start === 'number') node.setSelectionRange(pendingFocus.start, pendingFocus.end)
        pendingFocus = null
      } else if (!state.busy) pendingFocus = null
    }
  }
  const tabs = [...document.querySelectorAll('[data-tab]')]
  tabs.forEach((b, index) => {
    b.addEventListener('click', () => { state.tab = b.dataset.tab; state.reader = null; render() })
    b.addEventListener('keydown', event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault()
      const next = tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length]
      next.focus(); next.click()
    })
  })
  $('open-add').addEventListener('click', () => { state.reader = null; state.add = !state.add; render() })
  $('refresh').addEventListener('click', () => void run(async () => undefined))
  $('scan').addEventListener('click', () => void run(async () => { const result = await request('packdeck.scan'); state.tab = 'library'; state.reader = null; return result }))
  render(); void run(async () => undefined)
})()
