import assert from 'node:assert/strict'

// Exercise the actual browser layout: jsdom cannot measure native controls.
export async function checkControlRows(scope, label) {
  const result = await scope.evaluate(root => {
    const faults = []
    let count = 0
    const rows = [
      '.pm-fields','.pm-actions','.lumo-sheet-actions','.lumo-cluster-form','.lumo-form-actions','.lumo-workforce-toolbar',
      '.lumo-role-toolbar','.lumo-role-fields','.lumo-workflow-actions','.lumo-agent-project-picker > div','.lumo-capability-add',
      '.lumo-agent-model:not(.lumo-agent-model-compact)','.lumo-settings-actions','.lumo-conversation-management-actions',
      '.lumo-trace-controls','.lumo-room-member-order','.lumo-dock-member-actions','.lumo-role-library-actions',
      '.lumo-model-actions','.lumo-user-form-actions','.lumo-create-footer',
    ].join(',')
    for (const row of root.querySelectorAll(rows)) {
      const bounds = row.getBoundingClientRect()
      if (!bounds.width) continue
      const controls = [...row.querySelectorAll(':scope > button,:scope > a[download],:scope > input,:scope > select,:scope > label > input,:scope > label > select,:scope > .lumo-agent-project-picker > div > :is(input,select)')]
        .filter(el => !el.matches('input:is([type=checkbox],[type=radio],[type=color],[type=file],[type=range]),select[multiple]') && el.getBoundingClientRect().width)
      const boxes = controls.map(el => {
        count++
        const box = el.getBoundingClientRect(), height = parseFloat(getComputedStyle(el).getPropertyValue('--lumo-control-size'))
        const name = el.getAttribute('aria-label') || el.textContent.slice(0,24) || el.tagName
        const isField = el.matches('input,select,.lumo-model-load')
        if (!height || box.height < height - 1 || (isField && Math.abs(box.height-height)>1)) faults.push([name,'height',box.height,height])
        if (box.left < bounds.left - 1 || box.right > bounds.right + 1) faults.push([name,'outside',row.className])
        if (el.matches('.pm-icon,.lumo-settings-icon,.lumo-chat-icon-button') && Math.abs(box.width-box.height)>1) faults.push([name,'icon',box.width,box.height])
        return { name,box }
      })
      for (const [i,a] of boxes.entries()) for (const b of boxes.slice(i+1)) {
        if (Math.min(a.box.bottom,b.box.bottom) <= Math.max(a.box.top,b.box.top)+1) continue
        if (Math.min(a.box.right,b.box.right) > Math.max(a.box.left,b.box.left)+1) faults.push([a.name,b.name,'overlap'])
        if (Math.abs(a.box.bottom-b.box.bottom)>1) faults.push([a.name,b.name,'bottom',a.box.bottom,b.box.bottom])
      }
    }
    for (const grid of root.querySelectorAll('.lumo-role-create .lumo-role-cards')) {
      const peers = new Map()
      for (const card of grid.querySelectorAll(':scope > fieldset')) {
        const rect = card.getBoundingClientRect()
        if (!rect.width) continue
        const controls = card.querySelectorAll(':scope > label > :is(input,select),:scope > .lumo-engine-model-picker > label > :is(select,.lumo-model-load),:scope > button:last-child')
        const boxes = Array.from(controls, el => el.getBoundingClientRect())
        const previous = peers.get(rect.top)
        if (previous) boxes.forEach((box,i) => {
          const other = previous[i]
          if (!other || Math.abs(box.bottom-other.bottom)>1 || Math.abs(box.height-other.height)>1) {
            faults.push(['role columns', i, box.bottom, other?.bottom])
          }
        })
        peers.set(rect.top, boxes)
      }
    }
    return { count,faults }
  })
  assert.deepEqual(result.faults, [], `${label} misaligned controls: ${JSON.stringify(result.faults)}`)
  return result.count
}
