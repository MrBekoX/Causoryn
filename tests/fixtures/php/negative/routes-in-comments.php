<?php

use Illuminate\Support\Facades\Route;

// Route::get('/line-comment', [CommentController::class, 'index']);
# Route::post('/hash-comment', [CommentController::class, 'store']);
/* Route::put('/block-comment', [CommentController::class, 'update']); */
/**
 * Route::delete('/doc-comment', [CommentController::class, 'destroy']);
 * class DocClass { public function docMethod() {} }
 * @test
 */
$sample = 'Route::get("/single-quoted", [StringController::class, "index"]);';
$other = "Route::get('/double-quoted', [StringController::class, 'index']); class InString {}";
$heredoc = <<<ROUTES
Route::get('/heredoc', [HeredocController::class, 'index']);
class InHeredoc { public function inHeredocMethod() {} }
ROUTES;
$nowdoc = <<<'ROUTES'
Route::get('/nowdoc', [NowdocController::class, 'index']);
function inNowdoc() {}
ROUTES;
$text = 'require "/a/b/c.php"; helper(); #[Route("/attribute-in-string")]';
