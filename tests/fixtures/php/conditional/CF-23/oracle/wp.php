<?php
// the two helpers of the host that the plugins call
function plugin_dir_path( $file ) {
	return dirname( $file ) . '/';
}
