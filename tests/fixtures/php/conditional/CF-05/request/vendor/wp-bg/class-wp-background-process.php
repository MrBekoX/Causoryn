<?php
if ( class_exists( 'WP_Background_Process', false ) ) {
	return;
}

abstract class WP_Background_Process {
	public function dispatch() {
		return 'my-plugin copy (v1.3)';
	}

	abstract protected function task( $item );
}
