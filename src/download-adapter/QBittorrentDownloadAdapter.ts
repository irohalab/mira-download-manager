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

import { DownloadAdapter } from './DownloadAdapter';
import { inject, injectable } from 'inversify';
import { BehaviorSubject, Observable } from 'rxjs';
import { ConfigManager } from '../utils/ConfigManager';
import axios from 'axios';
import FormData from 'form-data';
import { join } from 'path';
import { nanoid } from 'nanoid';
import { QBittorrentInfo } from '../domain/QBittorrentInfo';
import { DatabaseService } from '../service/DatabaseService';
import { DownloaderType } from '../domain/DownloaderType';
import { QBittorrentState } from '../domain/QBittorrentState';
import { DownloadJob } from '../entity/DownloadJob';
import { JobStatus } from '../domain/JobStatus';
import { TorrentFile } from '../domain/TorrentFile';
import { TorrentInfo } from '../domain/TorrentInfo';
import { getTorrentHash } from '../utils/torrent-utils';
import { promisify } from 'util';
import { Sentry, TYPES } from '@irohalab/mira-shared';
import { getStdLogger } from '../utils/Logger';

const TMP_ID_SIZE = 8;
const REFRESH_INFO_INTERVAL = 5000;

const RETRY_DELAY = 5000;
const MAX_RETRY_COUNT = 10;

const sleep = promisify(setTimeout);
const logger = getStdLogger();

@injectable()
export class QBittorrentDownloadAdapter implements DownloadAdapter {
    private readonly _baseUrl: string;
    public _cookie: string;
    private _timerId: NodeJS.Timeout;
    private _statusChangeSubject = new BehaviorSubject<string>(null);
    private _deleteSubject = new BehaviorSubject<string>(null);

    private _lastError: Error;
    private _retryCount: number = 0;

    constructor(@inject(TYPES.ConfigManager) private _configManager: ConfigManager,
                @inject(TYPES.DatabaseService) private _databaseService: DatabaseService,
                @inject(TYPES.Sentry) private _sentry: Sentry) {
        this._baseUrl = this._configManager.getQBittorrentConfig().api_url;
    }

    public async connect(enableEvent: boolean): Promise<void> {
        try {
            this._retryCount = 0;
            await this.login();
        } catch (exception: any) {
            logger.warn(exception);
            if (this._retryCount < MAX_RETRY_COUNT) {
                await sleep(RETRY_DELAY);
                this._retryCount++;
                await this.connect(enableEvent);
            } else {
                throw exception;
            }
        }

        if (enableEvent) {
            this.checkTorrentStatus();
        }
    }

    public async download(torrentUrlOrMagnet: string, downloadLocation: string): Promise<string> {
        let savePath = downloadLocation || this._configManager.defaultDownloadLocation();
        const tmpId = nanoid(TMP_ID_SIZE);
        savePath = join(savePath, tmpId);
        const form = new FormData();
        form.append('urls', torrentUrlOrMagnet);
        form.append('savepath', savePath);
        // form.append('tags', tmpId);
        const headers = form.getHeaders({
            Cookie: this._cookie,
            'Content-Length': form.getLengthSync()
        });
        const hash = await getTorrentHash(torrentUrlOrMagnet);
        let added = false;
        let retried = false;
        while(!added) {
            try {
                await axios.post(`${this._baseUrl}/torrents/add`, form, {
                    headers
                });
                added = true;
            } catch (ex) {
                if (ex.response && ex.response.status === 403 && !retried) {
                    await this.login();
                    retried = true;
                } else {
                    throw ex;
                }
            }
        }

        // wait until torrent can be queried by the hash
        await this.ensureExists(hash);
        return hash;
    }

    public async pause(torrentId: string): Promise<void> {
        await this.sendRequest('/torrents/pause', {
            hashes: torrentId.toLocaleLowerCase()
        }, 'POST');
    }

    public async resume(torrentId: string): Promise<void> {
        await this.sendRequest('/torrents/resume', {
            hashes: torrentId.toLocaleLowerCase()
        }, 'POST');
    }

    public async remove(torrentId: string, deleteFiles: boolean): Promise<void> {
        const info = await this.getTorrentInfo(torrentId);
        await this.sendRequest('/torrents/delete', {
            hashes: torrentId,
            deleteFiles: deleteFiles ? 'true' : 'false'
        }, 'POST');
        try {
            await this._databaseService.getCleanUpTaskRepository().addTempFolderPath(info.save_path);
        } catch (e) {
            logger.warn(e);
            this._sentry.capture(e);
        }
    }

    public async getTorrentInfo(torrentId: string): Promise<TorrentInfo> {
        const response = await this.sendRequest('/torrents/properties', {
            hash: torrentId.toLocaleLowerCase()
        });
        return response.data as TorrentInfo;
    }

    public async getTorrentContent(torrentId: string): Promise<TorrentFile[]> {
        const response = await this.sendRequest('/torrents/files', {
            hash: torrentId.toLocaleLowerCase()
        });
        return response.data.filter(f => {
            return f.progress === 1;
        }) as TorrentFile[];
    }

    public downloadStatusChanged(): Observable<string> {
        return this._statusChangeSubject.asObservable();
    }
    public torrentDeleteEvent(): Observable<string> {
        return this._deleteSubject.asObservable();
    }

    private async login(): Promise<void> {
        const config = this._configManager.getQBittorrentConfig();
        const username = config.username;
        const password = config.password;
        const response = await axios.post(
            `${this._baseUrl}/auth/login`,
            new URLSearchParams({ username, password }),
            {
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded'
                }
            }
        );
        if (response.statusText !== 'OK') {
            throw new Error('Auth failed, invalid credential');
        }
        const cookies = response.headers['set-cookie'];

        if (Array.isArray(cookies)) {
            this._cookie = cookies.filter(cookie => cookie.includes('SID='))[0];
        } else {
            throw new Error('Auth failed, set-cookie is not an array');
        }
    }

    private checkTorrentStatus(): void {
        this._databaseService.getJobRepository().listUnsettledJobs(DownloaderType.qBittorrent)
            .then((jobs) => {
                // console.log('Unsettled Jobs: ' + jobs.map(job => `${job.id} - ${job.torrentId}`).join(' | '));
                this.sendRequest('/torrents/info', null)
                    .then(res => res.data as QBittorrentInfo[])
                    .then((infoList: QBittorrentInfo[]) => {
                        // console.log('torrentInfos: ' + infoList.map(info => info.hash).join(' | '));
                        const infoIdMapping = {};
                        for (let i = 0; i < infoList.length; i++) {
                            infoIdMapping[infoList[i].hash] = i;
                        }
                        let info;
                        const changedJobIds: string[] = [];
                        for (const job of jobs) {
                            if (infoIdMapping.hasOwnProperty(job.torrentId)) {
                                info = infoList[infoIdMapping[job.torrentId]];
                                const status = QBittorrentDownloadAdapter.convertStateToJobStatus(info.state);
                                if (status !== job.status) {
                                    changedJobIds.push(job.id);
                                }
                                this.updateInfo(job, info);
                            } else {
                                // torrent got deleted
                                job.status = JobStatus.Removed;
                            }
                        }
                        return this.updateJobs(jobs)
                            .then(() => {
                                for (const job of jobs) {
                                    if (job.status === JobStatus.Removed) {
                                        this.notifyTorrentDelete(job);
                                    } else if (changedJobIds.indexOf(job.id) !== -1) {
                                        this.notifyStatusChanged(job);
                                    }
                                }
                            });
                    })
                    .then(() => {
                        this._timerId = setTimeout(() => {
                            this.checkTorrentStatus();
                        }, REFRESH_INFO_INTERVAL);
                    });
            })
            .catch((error) => {
                if (!this._lastError || (error && error.message !== this._lastError.message)) {
                    this._sentry.capture(error);
                }
                // reschedule checkTorrentStatus() in case there is an error.
                clearTimeout(this._timerId);
                this._timerId = setTimeout(() => {
                    this.checkTorrentStatus();
                }, REFRESH_INFO_INTERVAL);
            });
    }

    private notifyTorrentDelete(job: DownloadJob) {
        this._deleteSubject.next(job.id);
    }

    private notifyStatusChanged(job: DownloadJob) {
        this._statusChangeSubject.next(job.id);
    }

    private updateInfo(job: DownloadJob, qbtInfo: QBittorrentInfo): void {
        job.status = QBittorrentDownloadAdapter.convertStateToJobStatus(qbtInfo.state);
        job.progress = qbtInfo.progress;
        job.torrentName = qbtInfo.name;
        job.downloadSpeed = qbtInfo.dlspeed;
        job.priority = qbtInfo.priority;
        job.size = qbtInfo.size;
        job.downloaded = qbtInfo.downloaded;
        job.amountLeft = qbtInfo.amount_left;
        job.availability = qbtInfo.availability;
        job.activeTime = qbtInfo.time_active;
        job.connectedLeechers = qbtInfo.num_leechs;
        job.connectedSeeds = qbtInfo.num_seeds;
        job.seeds = qbtInfo.num_complete;
        job.leechers = qbtInfo.num_incomplete;
        job.eta = qbtInfo.eta;
        if (qbtInfo.state === QBittorrentState.missingFiles) {
            job.errorInfo = {message: 'missingFiles'};
        }
    }

    private async updateJobs(jobs: DownloadJob[]): Promise<void> {
        try {
            await this._databaseService.getJobRepository().save(jobs);
        } catch (ex) {
            logger.error(ex);
            this._sentry.capture(ex);
        }
    }

    private static convertStateToJobStatus(state: string): JobStatus {
        switch (state) {
            case QBittorrentState.error:
            case QBittorrentState.missingFiles:
                return JobStatus.Error;
            case QBittorrentState.queuedDL:
            case QBittorrentState.allocating:
            case QBittorrentState.checkingDL:
            case QBittorrentState.checkingResumeData:
            case QBittorrentState.unknown:
                return JobStatus.Pending;
            case QBittorrentState.downloading:
            case QBittorrentState.stalledDL:
            case QBittorrentState.forcedDL:
            case QBittorrentState.metaDL:
                return JobStatus.Downloading;
            case QBittorrentState.uploading:
            case QBittorrentState.checkingUP:
            case QBittorrentState.pausedUP:
            case QBittorrentState.forcedUP:
            case QBittorrentState.stalledUP:
            case QBittorrentState.queuedUP:
                return JobStatus.Complete;
            case QBittorrentState.pausedDL:
                return JobStatus.Paused;
            default:
                return JobStatus.Removed;
        }
    }

    private async ensureExists(torrentHash: string): Promise<void> {
        await sleep(50);
        let found = false;
        while(!found) {
            try {
                await this.getTorrentInfo(torrentHash);
                found = true;
            } catch (ex) {
                if (ex.response && ex.response.status === 404) {
                    await sleep(50);
                } else {
                    throw ex;
                }
            }
        }
    }

    /**
     * send request to qbittorrent daemon, when auth failed try re-auth.
     * @param pathname relative path name with the leading slash
     * @param params query params for GET or form-urlencoded fields for POST
     * @param method HTTP method to use
     * @param retried internal used only
     * @private
     */
    private async sendRequest(
        pathname: string,
        params: Record<string, string> | null,
        method: 'GET' | 'POST' = 'GET',
        retried: boolean = false
    ): Promise<any> {
        try {
            if (method === 'POST') {
                return await axios.post(
                    this._baseUrl + pathname,
                    params ? new URLSearchParams(params) : undefined,
                    {
                        headers: {
                            Cookie: this._cookie,
                            'Content-Type': 'application/x-www-form-urlencoded'
                        }
                    }
                );
            }
            return await axios.get(this._baseUrl + pathname, {
                params: params,
                headers: {Cookie: this._cookie}
            });
        } catch (err) {
            if (err.response && err.response.status === 403 && !retried) {
                await this.login();
                return this.sendRequest(pathname, params, method, true);
            } else {
                throw err;
            }
        }
    }
}