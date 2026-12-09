<?php
interface Acme_Renderable {
	public function render();
}
trait Acme_Hooks {
	public function boot() {
		return 'other hooks';
	}
}
