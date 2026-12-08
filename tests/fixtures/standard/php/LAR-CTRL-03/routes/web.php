<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::group(['controller' => UserController::class], function () {
    Route::get('/users', 'index');
});
