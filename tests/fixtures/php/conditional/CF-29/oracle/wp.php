<?php
function plugin_dir_path( $file ) { return rtrim( dirname( $file ), '/' ) . '/'; }
define( 'E_HOST_DIR', __DIR__ . '/../request/pe/' );
