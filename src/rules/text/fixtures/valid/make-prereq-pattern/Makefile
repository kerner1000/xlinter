apply-traefik-config-example-app-prod: example-app-prod-guard
	@kubectl apply -f clusters/example-app-prod/traefik-config.yaml

apply-cluster-example-app-prod: example-app-prod-guard apply-cert-manager-example-app-prod apply-traefik-config-example-app-prod
	@echo done
