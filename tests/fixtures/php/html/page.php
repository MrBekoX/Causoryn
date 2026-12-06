<!DOCTYPE html>
<html>
<head><title>class Fake { function nothing() {} }</title></head>
<body>
<p>Route::get('/not-a-route', [Fake::class, 'nothing']); helper(1); new Thing();</p>
<script>function jsFunction() { return Route::get('/js'); }</script>
</body>
</html>
