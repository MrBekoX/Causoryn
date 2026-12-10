<?php
define( 'C_LIB_DIR', __DIR__ . '/lib/' );
require_once C_LIB_DIR . 'class-c-client.php';

function c2_run() {
	return C2_Client::v();
}
