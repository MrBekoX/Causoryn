<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::prefix('{locale}')->where(['locale' => '[a-z]{2}'])->group(function () {
    Route::get('/about', [UserController::class, 'index']);
});
