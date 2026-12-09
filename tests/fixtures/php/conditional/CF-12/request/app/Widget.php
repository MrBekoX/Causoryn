<?php
class Widget implements Acme_Renderable {
	use Acme_Hooks;

	public function render() {
		return $this->boot();
	}
}
