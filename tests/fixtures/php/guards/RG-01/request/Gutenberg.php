<?php

if ( class_exists( 'WP_Block_Compat' ) ) {
	return;
}

class WP_Block_Compat {
	public function render() { return $this->wrap( 'x' ); }
	private function wrap( $s ) { return "<p>$s</p>"; }
}
