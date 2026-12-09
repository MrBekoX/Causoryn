<?php
// another plugin that bundles the same libraries, loaded first: it defines the directory constants and loads its own copies
define( 'A_LIB_DIR', __DIR__ . '/otherlib/' );
define( 'B_LIB_VERSION', '2.0.0' );
define( 'B_LIB_DIR', __DIR__ . '/otherlib/' );
require_once A_LIB_DIR . 'class-a-client.php';
require_once B_LIB_DIR . 'class-b-client.php';
