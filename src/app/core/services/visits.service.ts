import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Router, NavigationEnd } from '@angular/router';
import { DOCUMENT } from '@angular/common';
import { filter, catchError } from 'rxjs/operators';
import { Observable, of } from 'rxjs';
import { environment } from '../../../environments/environment';
import {
  RecordVisitDto,
  UpdateVisitorNameRequest,
  VisitResponseDto,
} from '../../shared/models/visit.model';


@Injectable({
  providedIn: 'root',
})
export class VisitsService {
  private readonly http = inject(HttpClient);
  private readonly router = inject(Router);
  private readonly document = inject(DOCUMENT);

  private readonly apiUrl =
  `${environment.backendUrl}/analytics/visits`;

  private readonly visitorsApiUrl =
  `${environment.backendUrl}/analytics/visitors`;
  
  getVisits(): Observable<VisitResponseDto[]> {
    return this.http.get<VisitResponseDto[]>(this.apiUrl);
  }

  deleteVisit(id: string): Observable<void> {
    return this.http.delete<void>(`${this.apiUrl}/${encodeURIComponent(id)}`);
  }

  /** Sets the visitorName on every visit recorded for this visitorId. */
  updateVisitorName(visitorId: string, visitorName: string): Observable<unknown> {
    const body: UpdateVisitorNameRequest = { visitorName };

    return this.http.patch<unknown>(
      `${this.visitorsApiUrl}/${encodeURIComponent(visitorId)}`,
      body,
    );
  }

  private readonly visitorStorageKey = 'kdevfolio_visitor_id';
  private readonly visitorNameStorageKey = 'kdevfolio_visitor_name';

  /**
   * Visits from these time zones are not recorded
   * (e.g. bot / crawler traffic that would skew analytics).
   */
  private readonly ignoredTimeZones = new Set<string>(['America/Los_Angeles']);

  /**
   * Visits are never recorded when the app runs locally (development).
   */
  private readonly localHostnames = new Set<string>([
    'localhost',
    '127.0.0.1',
    '0.0.0.0',
    '[::1]',
    '::1',
  ]);
  private started = false;

  /**
   * Start tracking Angular page navigations.
   * Call once from the root component.
   */
  startTracking(): void {
    if (this.started || !this.document.defaultView) {
      return;
    }

    this.started = true;

    this.router.events
      .pipe(filter((event) => event instanceof NavigationEnd))
      .subscribe((event) => {
        const navigation = event as NavigationEnd;
        this.recordVisit(navigation.urlAfterRedirects);
      });
  }

  /**
   * Send a page-view event to the Spring Boot API.
   */
  private recordVisit(url: string): void {
    if (this.isLocalhost()) {
      console.debug('[VisitsService] Visit not recorded (running on localhost).');
      return;
    }

    const payload = this.buildPayload(url);

    if (this.ignoredTimeZones.has(payload.timeZone)) {
      console.debug(
        `[VisitsService] Visit not recorded (ignored time zone: ${payload.timeZone}).`,
      );
      return;
    }

    this.http
      // keepalive (fetch backend) lets the request finish even if the page is closed.
      .post<VisitResponseDto>(this.apiUrl, payload, { keepalive: true })
      .pipe(
        catchError((error) => {
          console.error(
            '[VisitsService] Failed to record visit:',
            error,
          );

          // Analytics failures must not disrupt the portfolio.
          return of(null);
        }),
      )
      .subscribe((response) => {
        if (response) {
          console.debug(
            '[VisitsService] Visit recorded:',
            response,
          );
          this.syncVisitorName(response, payload);
        }
      });
  }

  /**
   * Whether the app is served from the local machine.
   */
  private isLocalhost(): boolean {
    const hostname = this.document.defaultView!.location.hostname.toLowerCase();

    return this.localHostnames.has(hostname) || hostname.endsWith('.localhost');
  }

  /**
   * Build a payload matching the backend RecordVisitDto.
   */
  private buildPayload(url: string): RecordVisitDto {
    const win = this.document.defaultView!;

    const visitorId = this.getVisitorId();

    return {
      visitorId,
      visitorName: this.getVisitorName(visitorId),
      path: this.getPathWithoutQuery(url),
      origin: this.getOrigin(url),
      pageTitle: this.document.title,
      deviceType: this.getDeviceType(),
      operatingSystem: this.getOperatingSystem(),
      platform: win.navigator.platform || 'unknown',
      browser: this.getBrowser(),
      browserLanguage: win.navigator.language || 'unknown',
      timeZone:
        Intl.DateTimeFormat().resolvedOptions().timeZone || 'unknown',
    };
  }

  /**
   * Read origin from the current URL.
   *
   * Examples:
   * /?origin=cv       -> cv
   * /?origin=linkedin -> linkedin
   * /                 -> direct
   */
  private getOrigin(url: string): string {
    const queryIndex = url.indexOf('?');

    if (queryIndex === -1) {
      return 'direct';
    }

    const query = url.slice(queryIndex + 1).split('#')[0];
    const params = new URLSearchParams(query);
    const origin = params.get('origin')?.trim().toLowerCase();

    if (!origin || !/^[a-z0-9_-]{1,50}$/.test(origin)) {
      return 'direct';
    }

    return origin;
  }

  /**
   * Generate or retrieve a persistent pseudonymous visitor UUID.
   */
  private getVisitorId(): string {
    const win = this.document.defaultView!;

    try {
      let visitorId = win.localStorage.getItem(
        this.visitorStorageKey,
      );

      if (!visitorId || !this.isValidUuid(visitorId)) {
        visitorId = win.crypto.randomUUID();

        win.localStorage.setItem(
          this.visitorStorageKey,
          visitorId,
        );
        // A new visitor starts with its name equal to its id.
        win.localStorage.setItem(this.visitorNameStorageKey, visitorId);
      }

      return visitorId;
    } catch {
      return win.crypto.randomUUID();
    }
  }

  /**
   * Retrieve the stored visitor name. It starts out equal to the visitorId
   * and is replaced by whatever name the backend holds for this visitor.
   */
  private getVisitorName(visitorId: string): string {
    const win = this.document.defaultView!;

    try {
      let visitorName = win.localStorage.getItem(this.visitorNameStorageKey)?.trim();

      if (!visitorName) {
        visitorName = visitorId;
        win.localStorage.setItem(this.visitorNameStorageKey, visitorName);
      }

      return visitorName;
    } catch {
      return visitorId;
    }
  }

  /**
   * The backend is the source of truth for the visitor name: when the saved
   * record carries a different name than the one sent, keep the backend's
   * name for the next visits.
   */
  private syncVisitorName(response: VisitResponseDto, sent: RecordVisitDto): void {
    const savedName = response.visitorName?.trim();

    if (
      !savedName ||
      savedName === sent.visitorName ||
      response.visitorId !== sent.visitorId
    ) {
      return;
    }

    try {
      this.document.defaultView!.localStorage.setItem(
        this.visitorNameStorageKey,
        savedName,
      );
    } catch {
      // Storage unavailable (private mode, blocked site data): nothing to persist.
    }
  }

  private isValidUuid(value: string): boolean {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value,
    );
  }

  /**
   * Remove query parameters and fragments from the stored path.
   */
  private getPathWithoutQuery(url: string): string {
    return url.split(/[?#]/, 1)[0] || '/';
  }

  /**
   * Infer the broad device category from the user agent.
   */
  private getDeviceType(): string {
    const ua = this.document.defaultView!.navigator.userAgent;

    if (/iPad|Tablet/i.test(ua)) {
      return 'tablet';
    }

    if (/Mobi|Android/i.test(ua) && !/iPad/i.test(ua)) {
      return 'mobile';
    }

    return 'desktop';
  }

  /**
   * Infer the browser family.
   */
  private getBrowser(): string {
    const ua = this.document.defaultView!.navigator.userAgent;

    if (/Edg\//i.test(ua)) return 'Edge';
    if (/OPR\//i.test(ua)) return 'Opera';
    if (/Firefox\//i.test(ua)) return 'Firefox';
    if (/CriOS\//i.test(ua)) return 'Chrome iOS';
    if (/Chrome\//i.test(ua)) return 'Chrome';
    if (/FxiOS\//i.test(ua)) return 'Firefox iOS';
    if (/Safari\//i.test(ua)) return 'Safari';

    return 'Other';
  }

  /**
   * Infer the operating system family.
   */
  private getOperatingSystem(): string {
    const nav = this.document.defaultView!.navigator;
    const ua = nav.userAgent;

    if (/Windows/i.test(ua)) return 'Windows';
    if (/Android/i.test(ua)) return 'Android';
    if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS';
    if (/Mac OS X|Macintosh/i.test(ua)) return 'macOS';
    if (/Linux/i.test(ua)) return 'Linux';

    return 'Other';
  }
}