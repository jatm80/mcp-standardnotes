{{/* Chart name, truncated to the DNS label limit. */}}
{{- define "mcp-standardnotes.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/* Fully qualified app name. */}}
{{- define "mcp-standardnotes.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{- define "mcp-standardnotes.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/* Labels shared by every pod of the release (server and login Job). */}}
{{- define "mcp-standardnotes.selectorLabels" -}}
app.kubernetes.io/name: {{ include "mcp-standardnotes.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/* Selects the server pods only; the login Job pods carry component=login. */}}
{{- define "mcp-standardnotes.serverSelectorLabels" -}}
{{ include "mcp-standardnotes.selectorLabels" . }}
app.kubernetes.io/component: server
{{- end }}

{{- define "mcp-standardnotes.labels" -}}
helm.sh/chart: {{ include "mcp-standardnotes.chart" . }}
{{ include "mcp-standardnotes.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "mcp-standardnotes.serviceAccountName" -}}
{{- include "mcp-standardnotes.fullname" . }}
{{- end }}

{{/*
Pod and container hardening, shared by the server and the login Job. Not
configurable on purpose. fsGroupChangePolicy OnRootMismatch keeps the kubelet
from re-chmodding the session file to group-writable on every mount (the
encrypted-file store refuses anything wider than 0600).
*/}}
{{- define "mcp-standardnotes.podSecurityContext" -}}
runAsNonRoot: true
runAsUser: 65532
runAsGroup: 65532
fsGroup: 65532
fsGroupChangePolicy: OnRootMismatch
seccompProfile:
  type: RuntimeDefault
{{- end }}

{{- define "mcp-standardnotes.containerSecurityContext" -}}
runAsNonRoot: true
runAsUser: 65532
runAsGroup: 65532
privileged: false
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop: ["ALL"]
seccompProfile:
  type: RuntimeDefault
{{- end }}

{{- define "mcp-standardnotes.image" -}}
{{- if .Values.image.digest }}
{{- printf "%s@%s" .Values.image.repository .Values.image.digest }}
{{- else }}
{{- printf "%s:%s" .Values.image.repository (default .Chart.AppVersion .Values.image.tag) }}
{{- end }}
{{- end }}

{{- define "mcp-standardnotes.claimName" -}}
{{- default (include "mcp-standardnotes.fullname" .) .Values.persistence.existingClaim }}
{{- end }}

{{/* Where the existing Secret is mounted. */}}
{{- define "mcp-standardnotes.secretsDir" -}}
/run/secrets/mcp-standardnotes
{{- end }}

{{/*
Volumes shared by the server and the login Job. Pass a dict with "root" (the
chart context) and "tokens" (mount the HTTP tokens file: server only).
*/}}
{{- define "mcp-standardnotes.volumes" -}}
{{- $ := .root }}
- name: tmp
  emptyDir:
    sizeLimit: {{ $.Values.tmpSizeLimit }}
- name: data
  persistentVolumeClaim:
    claimName: {{ include "mcp-standardnotes.claimName" $ }}
- name: secrets
  secret:
    secretName: {{ $.Values.existingSecret }}
    defaultMode: 288 # 0440: readable through the fsGroup only
    items:
      {{- if .tokens }}
      - key: {{ $.Values.secretKeys.tokens }}
        path: tokens.json
      {{- end }}
      - key: {{ $.Values.secretKeys.storeKey }}
        path: store.key
      {{- with $.Values.secretKeys.storeOldKey }}
      - key: {{ . }}
        path: store.old.key
      {{- end }}
{{- end }}

{{- define "mcp-standardnotes.volumeMounts" -}}
- name: tmp
  mountPath: /tmp
- name: data
  mountPath: /data
- name: secrets
  mountPath: {{ include "mcp-standardnotes.secretsDir" . }}
  readOnly: true
{{- end }}

{{/* Session store settings, shared by the server and the login Job. */}}
{{- define "mcp-standardnotes.storeEnv" -}}
- name: SN_CREDENTIAL_STORE
  value: encrypted-file
- name: SN_STORE_FILE
  value: /data/session.enc
- name: SN_STORE_KEY_FILE
  value: {{ include "mcp-standardnotes.secretsDir" . }}/store.key
{{- if .Values.secretKeys.storeOldKey }}
- name: SN_STORE_OLD_KEY_FILE
  value: {{ include "mcp-standardnotes.secretsDir" . }}/store.old.key
{{- end }}
{{- end }}

{{/* Standard Notes endpoint settings, shared by the server and the login Job. */}}
{{- define "mcp-standardnotes.snEnv" -}}
- name: SN_EMAIL
  value: {{ .Values.sn.email | quote }}
- name: SN_SERVER_URL
  value: {{ .Values.sn.serverUrl | quote }}
{{- with .Values.sn.allowedHosts }}
- name: SN_ALLOWED_HOSTS
  value: {{ join "," . | quote }}
{{- end }}
{{- with .Values.sn.certFingerprints }}
- name: SN_CERT_FINGERPRINT
  value: {{ join "," . | quote }}
{{- end }}
{{- end }}

{{/*
MCP_ALLOWED_HOSTS (DNS-rebinding protection): the Ingress hosts or HTTPRoute
hostnames, the in-cluster Service names, then http.extraAllowedHosts. Entries
without a port match any port.
*/}}
{{- define "mcp-standardnotes.allowedHosts" -}}
{{- $hosts := list }}
{{- if .Values.ingress.enabled }}
{{- $hosts = concat $hosts .Values.ingress.hosts }}
{{- end }}
{{- if .Values.httpRoute.enabled }}
{{- $hosts = concat $hosts .Values.httpRoute.hostnames }}
{{- end }}
{{- if .Values.http.allowServiceHosts }}
{{- $svc := include "mcp-standardnotes.fullname" . }}
{{- $ns := .Release.Namespace }}
{{- $hosts = concat $hosts (list $svc (printf "%s.%s" $svc $ns) (printf "%s.%s.svc" $svc $ns) (printf "%s.%s.svc.%s" $svc $ns .Values.clusterDomain)) }}
{{- end }}
{{- $hosts = concat $hosts .Values.http.extraAllowedHosts }}
{{- join "," (uniq $hosts) }}
{{- end }}
