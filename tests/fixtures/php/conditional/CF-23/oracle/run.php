<?php
require __DIR__ . '/wp.php';
require __DIR__ . '/other.php';
require __DIR__ . '/../request/pa/a.php';
require __DIR__ . '/../request/pb/b.php';
require __DIR__ . '/../request/pc/c.php';
require __DIR__ . '/../request/pd/d.php';
require __DIR__ . '/../request/pe/e.php';
require __DIR__ . '/../request/pf/f.php';
require __DIR__ . '/../request/pg/g.php';
foreach (['A', 'B', 'C', 'D'] as $l) {
	$class = new ReflectionClass($l . '_Util');
	echo $l, ' util is declared in ', basename($class->getFileName()), ' and returns ', ($l . '_Util')::x(), "\n";
}
foreach (['E', 'F', 'G'] as $l) {
	$class = new ReflectionClass($l . '_Util');
	echo $l, ' util is declared in ', basename($class->getFileName()), ' and returns ', ($l . '_Util')::x(), "\n";
}
