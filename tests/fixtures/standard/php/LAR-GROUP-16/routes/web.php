<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

$attributes = ['prefix' => 'shop', 'middleware' => ['web']];
Route::group($attributes, function () {
    Route::get('/cart', [UserController::class, 'index']);
});
