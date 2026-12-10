<?php
function plugin_dir_path( $file ) { return rtrim( dirname( $file ), '/' ) . '/'; }
require __DIR__ . '/other.php';
require __DIR__ . '/../request/pa/pa.php';
require __DIR__ . '/../request/pb/pb.php';
require __DIR__ . '/../request/pc/pc.php';
require __DIR__ . '/../request/pd/pd.php';
require __DIR__ . '/../request/pe/pe.php';
foreach ( array( 'a', 'b', 'c', 'd', 'e' ) as $l ) {
	$class = new ReflectionClass( strtoupper( $l ) . '_Sanitizer' );
	echo $l, ' ', basename( dirname( dirname( $class->getFileName() ) ) ), ' ', call_user_func( $l . '_render', ' x ' ), "\n";
}
