<?php
function plugin_dir_path( $file ) { return rtrim( dirname( $file ), '/' ) . '/'; }
define( 'ABSPATH', __DIR__ . '/' );
