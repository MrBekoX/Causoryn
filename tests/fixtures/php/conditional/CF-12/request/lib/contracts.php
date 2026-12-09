<?php
if ( ! interface_exists( 'Acme_Renderable' ) ) {
	interface Acme_Renderable {
		public function render();
	}
}
if ( ! trait_exists( 'Acme_Hooks' ) ) {
	trait Acme_Hooks {
		public function boot() {
			return 'request hooks';
		}
	}
}
