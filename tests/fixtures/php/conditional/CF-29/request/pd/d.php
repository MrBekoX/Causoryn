<?php
define( 'D_PATH', plugin_dir_path( __FILE__ ) );
define( 'D_INC', D_PATH . 'includes/' );
require_once D_INC . 'class-d-client.php';

function d_run() {
	return D_Client::v();
}
