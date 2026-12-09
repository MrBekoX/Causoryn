<?php
require __DIR__ . '/other.php';
require __DIR__ . '/../request/src/Money.php';
require __DIR__ . '/../request/src/Cart.php';
echo (new Acme\App\Cart(1))->total(), "\n";
$r = new ReflectionClass('Acme\\App\\Cart');
echo 'parent declared in: ', basename($r->getParentClass()->getFileName()), "\n";
