<?php
require __DIR__ . '/wp.php';
require __DIR__ . '/other.php';
require __DIR__ . '/../request/pa/a.php';
require __DIR__ . '/../request/pb/b.php';
require __DIR__ . '/../request/pd/d.php';
require __DIR__ . '/../request/pe/e.php';
echo a_run(), ' ', b_run(), ' ', d_run(), ' ', e_run(), "\n";
