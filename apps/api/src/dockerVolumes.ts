import * as path from "path";
import { isPathInside } from "./security.js";

/**
 * Bind mounts of non-admin containers, inside <pool>/docker/ (dockerSpecViolation
 * already refused everything else). Every user's data lives there side by side,
 * one directory per container, so the directory must also be the user's own.
 */
export interface DockerVolumeCheck {
  userId: number;
  /** Absolute paths, symlinks already resolved. */
  hostPaths: string[];
  /** <pool>/docker of each pool, symlinks already resolved. */
  roots: string[];
  /** Owner of docker/<segment>; undefined when nobody is known to use it. */
  ownerOf: (segment: string) => number | null | undefined;
  /** docker/<segment> exists in this root and is not empty. */
  hasData: (root: string, segment: string) => boolean;
  /** Bind sources of the user's other containers. */
  mounted: string[];
}

const strictlyInside = (child: string, parent: string) => child !== parent && isPathInside(child, parent);

/** First directory of `hostPath` below a root, or null for the root itself / outside. */
export function dockerVolumeSegment(hostPath: string, roots: string[]): { root: string; segment: string } | null {
  for (const root of roots) {
    if (!strictlyInside(hostPath, root)) continue;
    return { root, segment: path.relative(root, hostPath).split(path.sep)[0] };
  }
  return null;
}

/** Reason to refuse these mounts, or null. */
export function dockerVolumeViolation(check: DockerVolumeCheck): string | null {
  for (const hostPath of check.hostPaths) {
    const place = dockerVolumeSegment(hostPath, check.roots);
    if (!place) return `Volume ${hostPath} would expose the volumes of every container.`;
    const owner = check.ownerOf(place.segment);
    if (owner !== check.userId && (owner !== undefined || check.hasData(place.root, place.segment))) {
      return `The volume directory "${place.segment}" already belongs to another container: choose another name.`;
    }
    // Docker resolves a bind source again at every start. A container that can
    // write in the parent directory could replace it by a symlink to "/".
    const clash = [...check.hostPaths, ...check.mounted].find((other) => strictlyInside(hostPath, other) || strictlyInside(other, hostPath));
    if (clash) return `Volumes ${hostPath} and ${clash} are nested: only an administrator can mount a directory inside another volume.`;
  }
  return null;
}
