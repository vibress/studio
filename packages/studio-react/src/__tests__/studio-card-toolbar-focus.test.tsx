import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { LexicalComposer } from '@lexical/react/LexicalComposer';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import {
  $createNodeSelection,
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $isNodeSelection,
  $setSelection,
  ParagraphNode,
  TextNode,
  type LexicalEditor,
} from 'lexical';
import { describe, expect, it } from 'vitest';
import { StudioCardComponent } from '../components/StudioCardComponent';

function TestCard({ onEditor }: { onEditor: (editor: LexicalEditor) => void }) {
  const [editor] = useLexicalComposerContext();
  onEditor(editor);
  return (
    <StudioCardComponent
      cardType="image"
      cardData={{ src: '/assets/current.png', alt: '', caption: '' }}
      nodeKey="toolbar-focus-card"
    />
  );
}

describe('StudioCardComponent media toolbar focus', () => {
  it('does not replace the editor text selection with a card selection', async () => {
    const editorRef: { current: LexicalEditor | null } = { current: null };
    render(
      <LexicalComposer
        initialConfig={{
          namespace: 'StudioCardToolbarFocusTest',
          nodes: [ParagraphNode, TextNode],
          onError: (error: Error) => {
            throw error;
          },
        }}
      >
        <TestCard
          onEditor={(instance) => {
            editorRef.current = instance;
          }}
        />
      </LexicalComposer>,
    );

    const testEditor = editorRef.current;
    if (!testEditor) throw new Error('Lexical editor did not initialize');
    await act(async () => {
      testEditor.update(() => {
        const text = $createTextNode('Selected editor text');
        $getRoot().append($createParagraphNode().append(text));
        const selection = $createRangeSelection();
        selection.anchor.set(text.getKey(), 0, 'text');
        selection.focus.set(text.getKey(), text.getTextContentSize(), 'text');
        $setSelection(selection);
      }, { discrete: true });
    });

    expect(testEditor.getEditorState().read(() => $isRangeSelection($getSelection()))).toBe(true);
    const trigger = screen.getByRole('button', { name: 'Edit alt text and caption' });
    const icon = trigger.querySelector('svg');
    if (!icon) throw new Error('Expected metadata icon');
    await act(async () => {
      expect(fireEvent.mouseDown(icon)).toBe(true);
      fireEvent.focus(trigger);
    });
    expect(testEditor.getEditorState().read(() => $isRangeSelection($getSelection()))).toBe(true);

    // Preserve the already-merged #51 behavior: outside clicks clear only
    // the card's node selection, while toolbar clicks leave it alone.
    await act(async () => {
      testEditor.update(() => {
        const selection = $createNodeSelection();
        selection.add('toolbar-focus-card');
        $setSelection(selection);
      }, { discrete: true });
    });
    const cardSelected = () => testEditor.getEditorState().read(() => {
      const selection = $getSelection();
      return $isNodeSelection(selection) && selection.has('toolbar-focus-card');
    });
    expect(cardSelected()).toBe(true);
    await act(async () => { fireEvent.mouseDown(icon); });
    expect(cardSelected()).toBe(true);
    await act(async () => { fireEvent.mouseDown(document.body); });
    expect(cardSelected()).toBe(false);
  });
});
