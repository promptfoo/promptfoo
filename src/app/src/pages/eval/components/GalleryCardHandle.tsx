import { useState } from 'react';
import type { DragEventHandler, KeyboardEventHandler } from 'react';

import { Button } from '@app/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@app/components/ui/dropdown-menu';
import { EyeOff, GripVertical, Plus, Trash2 } from 'lucide-react';

export default function GalleryCardHandle({
  title,
  isPlaceholder,
  onAddPlaceholder,
  onRemove,
  onDragStart,
  onDragEnd,
  onKeyDown,
}: {
  title: string;
  isPlaceholder: boolean;
  onAddPlaceholder: () => void;
  onRemove: () => void;
  onDragStart: DragEventHandler<HTMLButtonElement>;
  onDragEnd: DragEventHandler<HTMLButtonElement>;
  onKeyDown: KeyboardEventHandler<HTMLButtonElement>;
}) {
  const [open, setOpen] = useState(false);
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          size="icon"
          variant="secondary"
          className="absolute left-2 top-2 size-8 cursor-grab shadow-sm opacity-0 pointer-events-none group-hover/card:opacity-100 group-hover/card:pointer-events-auto group-focus-within/card:opacity-100 group-focus-within/card:pointer-events-auto data-[state=open]:opacity-100 data-[state=open]:pointer-events-auto [@media(hover:none)]:opacity-100 [@media(hover:none)]:pointer-events-auto active:cursor-grabbing"
          aria-label={isPlaceholder ? 'Move placeholder' : `Move result ${title}`}
          title="Drag to reorder, or click for card options. Use arrow keys to move."
          draggable
          // Open on click release so pressing the handle can still begin a native drag.
          onPointerDownCapture={(event) => {
            if (event.button === 0) {
              event.stopPropagation();
            }
          }}
          onClick={() => setOpen((value) => !value)}
          onDragStart={onDragStart}
          onDragEnd={onDragEnd}
          onKeyDown={onKeyDown}
        >
          <GripVertical className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuItem onSelect={onAddPlaceholder}>
          <Plus className="mr-2 size-4" />
          Add placeholder to the right
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onRemove}>
          {isPlaceholder ? <Trash2 className="mr-2 size-4" /> : <EyeOff className="mr-2 size-4" />}
          {isPlaceholder ? 'Remove placeholder' : 'Hide result'}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
