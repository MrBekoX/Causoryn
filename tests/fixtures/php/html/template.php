<div class="card">
<?php
namespace Views;

function render(array $items): string
{
    return implode(',', $items);
}

class Card
{
    public function title(): string
    {
        return 'card';
    }
}
?>
<ul>
<?php foreach ($items as $item): ?>
    <li><?= $item ?></li>
<?php endforeach; ?>
</ul>
<? function shortTag() { return 1; } ?>
<?= render($items) ?>
<p>function inHtml() {} class InHtml {}</p>
