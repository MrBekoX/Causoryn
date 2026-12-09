<?php
class My_Sync_Process extends WP_Background_Process {
	protected function task( $item ) {
		return false;
	}

	public function start() {
		return $this->dispatch();
	}
}
