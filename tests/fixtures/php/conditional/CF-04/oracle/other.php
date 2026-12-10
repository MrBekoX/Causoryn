<?php
if ( ! class_exists( 'WP_Background_Process' ) ) {
	abstract class WP_Background_Process {
		public function __construct() {
			echo "other-plugin constructor ran\n";
		}

		public function dispatch() {
			return 'other-plugin copy (v1.0)';
		}

		abstract protected function task( $item );
	}
}
