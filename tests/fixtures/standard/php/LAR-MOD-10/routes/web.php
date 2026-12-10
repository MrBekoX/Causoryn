<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::get('/a', [UserController::class, 'index'])->NAME('a');
Route::PREFIX('p')->group(function () {
    Route::get('/b', [UserController::class, 'index']);
});
