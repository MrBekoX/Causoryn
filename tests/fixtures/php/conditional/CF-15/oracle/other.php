<?php
abstract class WP_Async_Request {
	public function __construct() {
		echo "other plugin constructor ran\n";
	}

	public function dispatch() {
		return 'other async dispatch';
	}
}
