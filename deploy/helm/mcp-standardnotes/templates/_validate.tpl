{{/*
Render-time checks. Included once, from deployment.yaml, so a bad
combination of values fails `helm install`/`helm template` as a whole.
*/}}
{{- define "mcp-standardnotes.validate" -}}
{{- $replicas := int .Values.replicaCount }}
{{- if or (lt $replicas 0) (gt $replicas 1) }}
{{- fail (printf "replicaCount must be 0 or 1 (got %v): run exactly one replica per account and session store (see docs/kubernetes.md)" .Values.replicaCount) }}
{{- end }}
{{- if not .Values.sn.email }}
{{- fail "sn.email is required: the Standard Notes account email" }}
{{- end }}
{{- if and .Values.ingress.enabled .Values.httpRoute.enabled }}
{{- fail "ingress.enabled and httpRoute.enabled are mutually exclusive: expose the server through one of them only" }}
{{- end }}
{{- if not .Values.existingSecret }}
{{- fail "existingSecret is required: a Secret holding the tokens file and the store key (see docs/kubernetes.md)" }}
{{- end }}
{{- end }}
