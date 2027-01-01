/**
 * Layers panel: add / rename / reorder layers and toggle per-layer editor
 * visibility + export inclusion — stored on the layer object via the document
 * PUT (SPEC §7 layers; export inclusion = `exportable`).
 */
import { useState } from 'react'

import type { Layer } from '../../api/types'
import { addLayer, moveLayer, patchLayer } from '../../plotforge-state/documentSession'
import type { DocumentEditor } from '../../plotforge-state/documentEditor'
import './panels.css'

const LAYER_KINDS = ['main', 'hidden', 'centerline', 'construction', 'hatch', 'annotation', 'dimension', 'text', 'border', 'unclassified']

export function LayersPanel({ editor }: { editor: DocumentEditor }): React.JSX.Element {
  const [newName, setNewName] = useState('')
  const doc = editor.doc

  if (!doc) {
    return (
      <section className="tf-card" data-testid="layers-panel">
        <h3>Layers</h3>
        <p className="tf-muted">Open a project to edit layers.</p>
      </section>
    )
  }

  return (
    <section className="tf-card" data-testid="layers-panel">
      <h3>Layers</h3>
      <ul className="tf-panel-list">
        {doc.layers.map((layer, index) => (
          <LayerRow key={layer.id} layer={layer} index={index} count={doc.layers.length} editor={editor} />
        ))}
      </ul>
      <div className="tf-row">
        <input
          type="text"
          placeholder="New layer name"
          value={newName}
          onChange={(event) => setNewName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && newName.trim()) {
              editor.update((doc_) => addLayer(doc_, newName.trim()))
              setNewName('')
            }
          }}
        />
        <button
          type="button"
          disabled={!newName.trim()}
          onClick={() => {
            editor.update((doc_) => addLayer(doc_, newName.trim()))
            setNewName('')
          }}
        >
          Add layer
        </button>
      </div>
    </section>
  )
}

function LayerRow({
  layer,
  index,
  count,
  editor,
}: {
  layer: Layer
  index: number
  count: number
  editor: DocumentEditor
}): React.JSX.Element {
  const [name, setName] = useState(layer.name)
  const dirty = name !== layer.name && name.trim().length > 0

  return (
    <li className="tf-layer-row" data-layer-id={layer.id}>
      <input
        type="checkbox"
        checked={layer.visible}
        title="Editor visibility"
        aria-label={`Visibility of ${layer.name}`}
        onChange={(event) => editor.update((doc_) => patchLayer(doc_, layer.id, { visible: event.target.checked }))}
      />
      <input
        type="checkbox"
        checked={layer.exportable}
        title="Include in exports"
        aria-label={`Export inclusion of ${layer.name}`}
        onChange={(event) => editor.update((doc_) => patchLayer(doc_, layer.id, { exportable: event.target.checked }))}
      />
      <input
        className="tf-layer-name"
        type="text"
        value={name}
        aria-label={`Name of layer ${layer.id}`}
        onChange={(event) => setName(event.target.value)}
        onBlur={() => {
          if (dirty) {
            editor.update((doc_) => patchLayer(doc_, layer.id, { name: name.trim() }))
          }
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && dirty) {
            editor.update((doc_) => patchLayer(doc_, layer.id, { name: name.trim() }))
          }
        }}
      />
      <select
        value={layer.kind}
        aria-label={`Kind of ${layer.name}`}
        onChange={(event) => editor.update((doc_) => patchLayer(doc_, layer.id, { kind: event.target.value }))}
      >
        {LAYER_KINDS.map((kind) => (
          <option key={kind} value={kind}>
            {kind}
          </option>
        ))}
      </select>
      <span className="tf-icon-btn-group">
        <button type="button" disabled={index === 0} aria-label={`Move ${layer.name} up`} onClick={() => editor.update((doc_) => moveLayer(doc_, layer.id, -1))}>
          ↑
        </button>
        <button
          type="button"
          disabled={index === count - 1}
          aria-label={`Move ${layer.name} down`}
          onClick={() => editor.update((doc_) => moveLayer(doc_, layer.id, 1))}
        >
          ↓
        </button>
      </span>
      <span className="tf-muted">{layer.id}</span>
    </li>
  )
}
