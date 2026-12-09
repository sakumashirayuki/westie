import { Portal, Root, Trigger } from "@radix-ui/react-dialog";
import type { ReactNode } from "react";

import { DialogBody, DialogContent, DialogHeader } from "./ui/dialog";

export function ImagePreview({
  src,
  name,
  className,
  children,
}: {
  src: string;
  name: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Root>
      <Trigger
        title={`查看 ${name}`}
        aria-label={`查看 ${name}`}
        className={className}
      >
        {children}
      </Trigger>
      <Portal>
        <DialogContent size="lg">
          <DialogHeader title={name} />
          <DialogBody className="flex items-center justify-center pb-6 pt-4">
            <img
              src={src}
              alt={name}
              className="max-h-[68vh] max-w-full object-contain"
            />
          </DialogBody>
        </DialogContent>
      </Portal>
    </Root>
  );
}
