<?php
if ( ! defined( 'A_LIB_DIR' ) ) {
	define( 'A_LIB_DIR', __DIR__ . '/lib/' );
}
require_once A_LIB_DIR . 'class-a-client.php';

function a_run() {
	return A_Client::v();
}
