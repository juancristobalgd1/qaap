// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type * as Dockerode from 'dockerode';
import { isInQaapDockerNamespace } from './qaap-docker-namespace';

export const QAAP_AGENT_TOOLCHAIN_LABEL = 'com.qaap.agent-toolchain';

/** A younger volume may belong to another backend of a deploy in progress, or to one being filled. */
export const QAAP_TOOLCHAIN_VOLUME_MIN_AGE_MS = 24 * 60 * 60 * 1000;

interface VolumeInfo {
    readonly Name: string;
    readonly Labels?: Record<string, string>;
    readonly CreatedAt?: string;
}

/**
 * Removes the agent toolchain volumes of earlier images. Every deploy ships a new image, hence a new 125 MB volume, and
 * nothing removed the old ones (76 GB on the production server in December 2026).
 *
 * Losing one is harmless: a toolchain is a copy made from the image, filled again on first use (a rollback included).
 * Docker itself refuses to remove a volume a container mounts, so a sandbox started from an older image keeps its own.
 */
export class QaapToolchainVolumeCleaner {

    /** `isInUse`: volumes this backend knows it will mount; asked again right before each removal. */
    constructor(protected readonly isInUse: (volume: string) => boolean) { }

    async clean(docker: Dockerode, now = Date.now()): Promise<{ readonly removed: number; readonly kept: number }> {
        const { Volumes } = await docker.listVolumes({ filters: { label: [`${QAAP_AGENT_TOOLCHAIN_LABEL}=true`] } as never });
        let removed = 0;
        let kept = 0;
        for (const volume of (Volumes ?? []) as VolumeInfo[]) {
            if (!this.isRemovable(volume, now)) {
                kept++;
                continue;
            }
            try {
                await docker.getVolume(volume.Name).remove();
                removed++;
            } catch {
                // Mounted by a container, or already gone.
                kept++;
            }
        }
        return { removed, kept };
    }

    protected isRemovable(volume: VolumeInfo, now: number): boolean {
        const createdAt = Date.parse(volume.CreatedAt ?? '');
        return volume.Labels?.[QAAP_AGENT_TOOLCHAIN_LABEL] === 'true'
            // Staging and production share a daemon: each cleans its own.
            && isInQaapDockerNamespace(volume.Labels)
            && Number.isFinite(createdAt) && now - createdAt >= QAAP_TOOLCHAIN_VOLUME_MIN_AGE_MS
            && !this.isInUse(volume.Name);
    }
}
