/*
 * Copyright 2020 IROHA LAB
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { inject, injectable } from 'inversify';
import {
    CORE_TASK_EXCHANGE,
    DOWNLOAD_MESSAGE_EXCHANGE,
    DOWNLOAD_TASK,
    DOWNLOAD_TASK_QUEUE,
    OutputArtifactMeta,
    RabbitMQService,
    TYPES,
    VIDEO_FILE_COMPLETE_EXCHANGE,
    VIDEO_FILE_COMPLETE_ROUTING_KEY,
    VIDEO_MANAGER_EXCHANGE,
    VIDEO_MANAGER_GENERAL,
    VIDEO_MANAGER_QUEUE, VideoFileCompleteMessage, VideoManagerMessage
} from '@irohalab/mira-shared';
import { DownloadTaskMessage } from './domain/DownloadTaskMessage';
import { DatabaseService } from './service/DatabaseService';
import { DownloadService } from './service/DownloadService';
import { DownloadJob } from './entity/DownloadJob';
import { basename, join, relative, sep } from 'path';
import { mkdir, realpath } from 'fs/promises';
import { ConfigManager } from './utils/ConfigManager';
import { FileManageService } from './service/FileManageService';
import { promisify } from 'util';
import { getStdLogger } from './utils/Logger';
import { VideoMetadata } from '@irohalab/mira-shared/domain/VideoMetadata';
import { randomUUID } from 'crypto';
import { KEY_DOWNLOAD_MESSAGE } from './TYPES_DM';

const sleep = promisify(setTimeout);
const logger = getStdLogger();
const S3_URL_PATTERN = /^s3:\/\/.+/;

@injectable()
export class DownloadManager {
    constructor(@inject(TYPES.RabbitMQService) private _mqService: RabbitMQService,
                private _downloadService: DownloadService,
                private _fileManageService: FileManageService,
                @inject(TYPES.ConfigManager) private _configManager: ConfigManager,
                @inject(TYPES.DatabaseService) private _databaseService: DatabaseService) {
    }

    public async start(): Promise<void> {
        await this._mqService.initPublisher(DOWNLOAD_MESSAGE_EXCHANGE, 'direct', KEY_DOWNLOAD_MESSAGE);
        await this._mqService.initPublisher(VIDEO_FILE_COMPLETE_EXCHANGE, 'direct', VIDEO_FILE_COMPLETE_ROUTING_KEY);
        await this._mqService.initConsumer(VIDEO_MANAGER_EXCHANGE, 'direct', VIDEO_MANAGER_QUEUE, VIDEO_MANAGER_GENERAL);
        await this._mqService.initConsumer(CORE_TASK_EXCHANGE, 'direct', DOWNLOAD_TASK_QUEUE, DOWNLOAD_TASK);

        await this._downloadService.start();

        await this._mqService.consume(VIDEO_MANAGER_QUEUE, async (msg) => {
            try {
                await this.onVideoManagerMessage(msg as VideoManagerMessage);
            } catch (ex) {
                logger.error(ex);
                return false;
            }
            return true;
        });

        await this._mqService.consume(DOWNLOAD_TASK_QUEUE, async (msg) => {
            try {
                await this.onDownloadTask(msg as DownloadTaskMessage);
            } catch (ex) {
                logger.warn(ex);
                await sleep(3000);
                return false;
            }
            return true;
        });
    }

    public async stop(): Promise<void> {
        // TODO: Clean up
    }

    private async onVideoManagerMessage(msg: VideoManagerMessage): Promise<void> {
        const root = this._configManager.defaultDownloadLocation();
        const savePath = join(root, msg.bangumiId);
        const files = msg.processedFiles;
        const typed = files.some(file => file.artifactMeta != null);
        if (typed && (files.filter(file => file.artifactMeta?.kind === 'video').length !== 1 ||
            files.some(file => !file.artifactMeta))) {
            throw new Error('An artifact set requires one video and metadata on every file');
        }
        const archive = files.some(file => file.artifactMeta?.kind === 'subtitle' && file.artifactMeta.origin === 'source')
            ? await this.privateArchivePath(root, msg.bangumiId) : undefined;
        const artifacts: {filePath: string, artifactMeta: OutputArtifactMeta}[] = [];
        const videoPaths: string[] = [];
        for (const processedFile of files) {
            const filename = FileManageService.processFilename(basename(processedFile.filename));
            const meta = processedFile.artifactMeta;
            let destination = savePath;
            if (!meta || meta.kind === 'video') {
                videoPaths.push(filename);
            } else if (meta.kind === 'subtitle' && meta.origin === 'source' && meta.clientPlayable === false && archive) {
                destination = archive;
            } else if (meta.kind !== 'subtitle' || meta.origin !== 'ai' || meta.clientPlayable !== true ||
                (meta.format !== 'vtt' && meta.format !== 'srt')) {
                throw new Error('Invalid subtitle artifact');
            }
            await this._fileManageService.download(processedFile, join(destination, filename), msg.jobExecutorId);
            if (meta) {
                artifacts.push({filePath: filename, artifactMeta: meta});
            }
        }
        // download thumbnail and keyframes image
        let metadata = null;
        if (msg.metadata) {
            const keyframeImagePathList: string[] = [];
            let thumbnailPath: string;
            const thumbnailFilename = FileManageService.processFilename(basename(msg.metadata.thumbnailPath.filename));
            thumbnailPath = join(savePath, thumbnailFilename);
            await this._fileManageService.download(msg.metadata.thumbnailPath, thumbnailPath, msg.jobExecutorId);
            for (const kfImageRemoteFile of msg.metadata.keyframeImagePathList ) {
                const keyframeImageFilename = FileManageService.processFilename(basename(kfImageRemoteFile.filename));
                const keyframeImagePath = join(savePath, keyframeImageFilename);
                await this._fileManageService.download(kfImageRemoteFile, keyframeImagePath, msg.jobExecutorId);
                keyframeImagePathList.push(keyframeImagePath);
            }
            metadata = Object.assign({}, msg.metadata, {thumbnailPath, keyframeImagePathList});
        }
        if (msg.isProcessed) {
            logger.info({message: 'video processed', video_id: msg.videoId, filenames: `[${msg.processedFiles.join(', ')}]`});
        } else {
            logger.info({message: 'not processed', video_id: msg.videoId});
        }
        // all work is done at download manager side.
        await this.publishDownloadComplete(msg, videoPaths, artifacts, metadata);
    }

    private async privateArchivePath(root: string, bangumiId: string): Promise<string> {
        if (!/^[\w-]+$/.test(bangumiId)) {
            throw new Error('Invalid Bangumi ID for subtitle archive');
        }
        const directory = join(this._configManager.subtitleArchiveLocation(), bangumiId);
        await mkdir(directory, {recursive: true, mode: 0o700});
        const path = await realpath(directory);
        const fromMedia = relative(await realpath(root), path);
        if (fromMedia !== '..' && !fromMedia.startsWith(`..${sep}`)) {
            throw new Error('Subtitle archive must be outside the served media directory');
        }
        return path;
    }

    private async onDownloadTask(msg: DownloadTaskMessage): Promise<void> {
        const job = new DownloadJob();
        job.bangumiId = msg.bangumiId;
        job.torrentUrl = msg.torrentUrl;
        job.videoId = msg.videoId;
        job.fileMapping = msg.fileMapping;
        job.downloadTaskMessage = msg;
        job.downloadTaskMessageId = msg.id;
        job.createTime = new Date();
        await this._downloadService.download(job);
    }

    private async publishDownloadComplete(msg: VideoManagerMessage,
                                          videoPaths: string[],
                                          artifacts: {filePath: string, artifactMeta: OutputArtifactMeta}[],
                                          metadata: Omit<VideoMetadata, 'thumbnailPath' | 'keyframeImagePathList'> & {thumbnailPath: string, keyframeImagePathList: string[]}): Promise<void> {
        if (metadata && metadata.thumbnailPath) {
            metadata.thumbnailPath = metadata.thumbnailPath.substring(metadata.thumbnailPath.indexOf(msg.bangumiId), metadata.thumbnailPath.length);
        }
        if (metadata && metadata.keyframeImagePathList) {
            metadata.keyframeImagePathList = metadata.keyframeImagePathList.map(p => p.substring(p.indexOf(msg.bangumiId), p.length));
        }
        const message: VideoFileCompleteMessage = {
            id: randomUUID(),
            version: msg.version,
            videoId: msg.videoId,
            bangumiId: msg.bangumiId,
            filePathList: videoPaths,
            ...(artifacts.length ? {artifacts} : {}),
            metadata
        };
        if (!await this._mqService.publish(VIDEO_FILE_COMPLETE_EXCHANGE, VIDEO_FILE_COMPLETE_ROUTING_KEY, message)) {
            throw new Error('Failed to publish video file completion');
        }
    }
}