<?php
require __DIR__ . '/other.php';
require __DIR__ . '/../request/pa/a.php';
require __DIR__ . '/../request/pb/b.php';
require __DIR__ . '/../request/pc/c.php';
require __DIR__ . '/../request/pd/d.php';
foreach ( array( 'a', 'b', 'c', 'd' ) as $l ) {
	echo $l, ' ', call_user_func( $l . '_render', ' x ' ), "\n";
}
