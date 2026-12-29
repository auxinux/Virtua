import React from "react";

export function LoadingSpinner() {
  return (
    <div className="flex h-full min-h-[8rem] items-center justify-center">
      <div className="h-6 w-6 animate-spin rounded-full border-2 border-accent-blue border-t-transparent" />
    </div>
  );
}
