<?php
define( 'C_LIB_DIR', __DIR__ . '/lib/' );
require_once C_LIB_DIR . 'class-c-client.php';

function c1_run() {
	return C1_Client::v();
}
