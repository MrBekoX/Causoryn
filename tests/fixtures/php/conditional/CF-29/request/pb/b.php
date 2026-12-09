<?php
if ( ! defined( 'B_LIB_VERSION' ) ) {
	require __DIR__ . '/lib/init.php';
}
require_once B_LIB_DIR . 'class-b-client.php';

function b_run() {
	return B_Client::v();
}
